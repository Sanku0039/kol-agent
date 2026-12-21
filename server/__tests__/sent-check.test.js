const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { openDb } = require('../db');
const { testConfig } = require('./helpers');
const { createMailer } = require('../mailer');
const { openGmailInbox, syncReplies } = require('../reply-sync');
const { attemptId } = require('../sent-check');
const { processDue } = require('../send-queue');

const user = 'sender@example.test';
const started = '2026-01-01T23:59:00.000Z';
const config = testConfig({ smtp: { user, pass: 'fake' } });
const to = i => 'creator-' + i + '@example.test';
const message = (i, patch = {}) => ({
  from: [{ address: user }], to: [{ address: to(i) }], subject: 'Invite', date: new Date(started),
  messageId: attemptId(user, 'e' + i, started), ...patch,
});

function setup(t, count = 1) {
  const db = openDb();
  t.after(() => db.close());
  for (let i = 0; i < count; i++) {
    db.raw.prepare("INSERT INTO channels(id,url,name,country,created_at) VALUES(?,?,'Creator','IN',?)").run('c' + i, to(i), started);
    db.raw.prepare("INSERT INTO emails(id,channel_id,to_email,subject,body,status,sender_key,created_at,last_attempt_at,attempts) " +
      "VALUES(?,?,?,'Invite',?,'needs_check','env',?,?,1)").run('e' + i, 'c' + i, to(i), 'Hello\nCreator', started, started);
  }
  return db;
}

function mockMailbox(envelopes) {
  let path = null;
  return Object.assign(new EventEmitter(), {
    connect: async () => {}, logout: async () => {},
    list: async () => [{ path: 'All', specialUse: '\\All' }, { path: '已发送', flags: new Set(['\\Sent']) }],
    sources: [], listings: 0,
    async getMailboxLock(folder, opts) {
      assert.equal(opts.readOnly, true);
      assert.equal(path, null);
      path = folder;
      return { release: () => { path = null; } };
    },
    async *fetch(range, query, options) {
      if (path === 'All') return;
      assert.equal(path, '已发送');
      if (query.envelope) {
        this.listings++;
        for (const [i, envelope] of envelopes.entries()) yield { uid: i + 1, envelope };
      } else {
        assert.equal(options.uid, true);
        for (const uid of range.split(',').map(Number)) {
          this.sources.push(uid);
          const e = envelopes[uid - 1];
          yield { uid, source: Buffer.from('Message-ID: ' + e.messageId + '\r\nContent-Type: text/plain\r\n\r\n' +
            (e.body || 'Hello\r\nCreator\r\n')) };
        }
      }
    },
  });
}

const sync = (db, client, cfg = config) => syncReplies({
  db, config: cfg, llm: null, secrets: {},
  openInbox: async acct => openGmailInbox({ ...acct, createClient: () => client }),
});

test('the SMTP Message-ID can be reconstructed after losing the receipt', async () => {
  let outbound;
  const mailer = createMailer({ config, createTransport: () => ({
    async sendMail(m) { outbound = m; return { messageId: m.messageId }; },
  }) });
  await mailer.send({ senderKey: 'env', to: to(0), subject: 'Invite', text: 'Hello', attempt: { id: 'e0', started } });
  assert.equal(outbound.messageId, message(0).messageId);
  assert.notEqual(outbound.messageId, attemptId(user, 'e0', '2026-01-02T00:01:00.000Z'));
  assert.notEqual(outbound.messageId, attemptId('other@example.test', 'e0', started));
});

test('100 pending, 60 accepted, 3 delayed copies: a later check confirms the remaining 3 and sends nothing', async t => {
  const db = setup(t, 100);
  const sent = Array.from({ length: 57 }, (_, i) => message(i));
  const client = mockMailbox(sent);
  const first = await sync(db, client);
  assert.deepEqual(first.errors, []);
  assert.equal(first.confirmed_sent, 57);
  assert.equal(client.listings, 1);
  assert.deepEqual(client.sources, []);
  sent.push(message(57), message(58), message(59));
  assert.equal((await sync(db, client)).confirmed_sent, 3);
  assert.equal((await sync(db, client)).confirmed_sent, 0);
  assert.equal((await db.queryOne("SELECT COUNT(*) n FROM emails WHERE status='sent'")).n, 60);
  assert.equal((await db.queryOne("SELECT COUNT(*) n FROM emails WHERE status='needs_check'")).n, 40);
  assert.equal((await db.queryOne("SELECT smtp_message_id FROM emails WHERE id='e0'")).smtp_message_id, message(0).messageId);
  assert.equal((await processDue({ db, mailer: { send: () => assert.fail('unexpected retry') } })).sent, 0);
});

test('an attempt ID takes priority over a similar template and does not need the body', async t => {
  const db = setup(t);
  const client = mockMailbox([message(0, { messageId: '<similar@example.test>' }), message(0)]);
  assert.equal((await sync(db, client)).confirmed_sent, 1);
  assert.equal((await db.queryOne('SELECT smtp_message_id FROM emails')).smtp_message_id, message(0).messageId);
  assert.deepEqual(client.sources, []);
});

test('legacy matching requires one sender, recipient, time, subject and body match', async t => {
  const db = setup(t, 7);
  const old = (i, patch = {}) => message(i, { messageId: '<legacy' + i + '@example.test>', ...patch });
  const client = mockMailbox([
    old(0, { date: new Date('2026-01-02T00:01:00Z') }),
    old(1, { body: 'Different' }), old(2, { subject: 'Other' }),
    old(3, { date: new Date('2026-01-02T00:20:00Z') }),
    old(4), old(4, { messageId: '<second@example.test>' }),
    old(5, { from: [{ address: 'other@example.test' }] }),
    message(6, { messageId: attemptId(user, 'e6', '2026-01-01T23:58:00Z') }),
  ]);
  assert.equal((await sync(db, client)).confirmed_sent, 1);
  assert.deepEqual(client.sources, [1, 2, 5, 6]);
  assert.equal((await db.queryOne("SELECT id FROM emails WHERE status='sent'")).id, 'e0');
});

test('a missing Sent folder and a reply-only account cannot certify a send', async t => {
  const db = setup(t);
  const client = mockMailbox([message(0)]);
  const replyOnly = testConfig({ replyInbox: { user, pass: 'fake' } });
  assert.equal((await sync(db, client, replyOnly)).confirmed_sent, 0);
  client.list = async () => [{ path: 'All', specialUse: '\\All' }];
  const result = await sync(db, client);
  assert.equal(result.errors.length, 1);
  assert.equal(client.listings, 0);
  assert.equal((await db.queryOne('SELECT status FROM emails')).status, 'needs_check');
});

test('a concurrent reply is never overwritten during an IMAP pass', async t => {
  const db = setup(t);
  const client = mockMailbox([message(0)]);
  const list = client.list;
  client.list = async () => {
    await db.exec("UPDATE emails SET status='replied' WHERE id='e0'");
    return list();
  };
  assert.equal((await sync(db, client)).confirmed_sent, 0);
  assert.equal((await db.queryOne('SELECT status FROM emails')).status, 'replied');
});
