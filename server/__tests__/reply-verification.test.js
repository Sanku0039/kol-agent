// Reply data: history is legacy_mailbox (the old mailbox's records), what our
// sync read is synced; both count in every rate, with "sent before the
// comparison date" alongside.
// Reply sync reads All Mail (SPECIAL-USE \All) with no look-back cap, one
// message per Message-ID, records each inbox's first and last pass, is off
// by default, and warns after 24 hours without a full pass.
const test = require('node:test');
const assert = require('node:assert/strict');
const rv = require('../reply-verification');
const rs = require('../reply-sync');
const ra = require('../roi-analysis');
const sp = require('../scoring-proposals');
const { setSetting } = require('../settings');
const { openDb } = require('../db');
const { loadConfig } = require('../config');
const { demoConfig, demoDeps, seed } = require('../demo');

const model = (live = {}, compareBefore = rv.DEFAULT_COMPARE_BEFORE) => ({ live: { PK: [], IN: [], BD: [], ...live }, compare_before: compareBefore });

test('reply source: the old mailbox\'s records, read by our sync, or still waiting for it', () => {
  const m = model({ BD: [{ key: 'env', since: '2026-10-05T00:00:00Z', ok_at: '2026-12-20T00:00:00Z' }] });
  const src = (market, sent_at, extra = {}) => rv.replySource(m, { market, sent_at, smtp_message_id: '<a@gmail.com>', ...extra }, 7);
  assert.equal(src('BD', '2026-10-10 10:00:00', { smtp_message_id: null }), 'legacy_mailbox');
  assert.equal(src('BD', '2026-10-10 10:00:00', { smtp_message_id: null, reply_at: '2026-10-11 10:00:00' }), 'legacy_mailbox', 'its replies too');
  assert.equal(src('BD', '2026-12-11T00:00:00Z'), 'synced');
  assert.equal(src('BD', '2026-12-14T00:00:00Z'), 'awaiting_sync', 'window ends after the last full pass');
  assert.equal(src('BD', '2026-12-14T00:00:00Z', { reply_at: '2026-12-15T00:00:00Z' }), 'synced', 'the sync already found the reply');
  assert.equal(src('PK', '2026-12-11T00:00:00Z'), 'awaiting_sync', 'no sync for that market');
  assert.deepEqual(rv.countSources(m, [{ sent_at: '2026-10-10', market: 'BD' }, { sent_at: null, market: 'BD' }]), { legacy_mailbox: 1, synced: 0, awaiting_sync: 0 });
  assert.equal(rv.sentBefore(m, '2026-10-27 23:59:59'), true);
  assert.equal(rv.sentBefore(m, '2026-10-28T00:00:00Z'), false);
});

test('analysis: reply rate on all emails, whatever their source, with "before the comparison date" alongside', async () => {
  const deps = demoDeps(demoConfig({ PORT: '0' }));
  try {
    await seed(deps);
    const { db } = deps;
    const params = await ra.analysisParams(db);
    const sum = (a, f) => ['P1', 'P2', 'P3'].reduce((x, t) => x + f(a.markets.all.tiers[t].funnel), 0);
    const a = ra.analyze(await ra.loadData(db), params);
    const all = sum(a, f => f.reply.n);
    assert.ok(all > 0);
    const src = (x, k) => sum(x, f => f.reply_sources[k]);
    assert.equal(src(a, 'legacy_mailbox') + src(a, 'synced') + src(a, 'awaiting_sync'), all, 'every email has a source');
    // The same emails as records of the old mailbox: the rate does not move.
    const rate = JSON.stringify(a.markets.all.tiers.P1.funnel.reply);
    await db.exec('UPDATE emails SET smtp_message_id = NULL');
    const l = ra.analyze(await ra.loadData(db), params);
    assert.equal(src(l, 'legacy_mailbox'), all);
    assert.equal(JSON.stringify(l.markets.all.tiers.P1.funnel.reply), rate, 'legacy records count like any other');
    assert.ok(sum(a, f => f.reply_before.n) <= all);
    assert.deepEqual(a.reply_verification.history, 'legacy_mailbox');
    assert.equal(a.reply_verification.drop_cause, 'not_found');
    assert.ok(a.notes.includes('history_replies_from_legacy_mailbox_confirmed_by_operator'));
    // The comparison date is a setting: far in the future, every email is "before".
    await setSetting(db, 'analysis', { reply_compare_before: '2100-01-01' });
    const b = ra.analyze(await ra.loadData(db), params);
    assert.equal(sum(b, f => f.reply_before.n), all);
  } finally { deps.db.close(); }
});

test('backtest: reply rates and P1 − P3 gaps on all emails and before the comparison date, side by side', async () => {
  const deps = demoDeps(demoConfig({ PORT: '0' }));
  try {
    await seed(deps);
    const [v4] = await sp.listProposals(deps.db);
    const b = v4.backtest;
    assert.equal(b.reply_verification.compare_before, rv.DEFAULT_COMPARE_BEFORE);
    for (const half of Object.values(b.halves)) {
      assert.ok(half.sent_before <= half.sent && half.sent_legacy + half.sent_synced <= half.sent);
      for (const s of Object.values(half.scorers)) assert.ok(s.reply_by_tier && s.reply_by_tier_before && s.tier_gap && s.tier_gap_before);
      assert.ok('diff' in half.gap_vs_current && 'diff' in half.gap_vs_current_before);
    }
    assert.ok(b.notes.some(n => n.startsWith('reply_sources')));
    assert.equal(Object.keys(b.channel_scores).length, b.population.channels);
  } finally { deps.db.close(); }
});

test('P1 − P3 gap: rates, interval, and the paired difference of two scorers', () => {
  const sent = [];
  for (let i = 0; i < 40; i++) sent.push({ channel_id: `a${i}`, replied: i < 30 });
  for (let i = 0; i < 40; i++) sent.push({ channel_id: `b${i}`, replied: i < 10 });
  const a = (cid) => (cid.startsWith('a') ? 80 : 20);
  const g = sp.tierGap(sent, a, { other: a, seed: 3, iterations: 300 });
  assert.equal(g.gap, 0.5);
  assert.ok(g.ci[0] < 0.5 && 0.5 < g.ci[1]);
  assert.equal(g.diff, 0);
  assert.deepEqual(g.diff_ci, [0, 0]);
  assert.equal(sp.tierGap(sent.slice(0, 40), a).gap, null, 'no P3 emails');
});

test('All Mail is found by SPECIAL-USE \\All, never a silent fallback to INBOX', () => {
  assert.equal(rs.allMailPath([{ path: 'INBOX', specialUse: '\\Inbox' }, { path: '[Gmail]/All Mail', specialUse: '\\All' }]), '[Gmail]/All Mail');
  assert.equal(rs.allMailPath([{ path: '[Gmail]/Alle Nachrichten', flags: new Set(['\\HasNoChildren', '\\All']) }]), '[Gmail]/Alle Nachrichten', 'localised name, by its flag');
  assert.throws(() => rs.allMailPath([{ path: 'INBOX', specialUse: '\\Inbox' }]), e => e.code === 'NO_ALL_MAIL');
});

test('one reply per Message-ID, also within one batch', () => {
  const contacts = [{ id: 'c1', email: 'a@example.com', sent_at: '2026-12-02 10:00:00' }];
  const m = { messageId: 'm1', from: 'a@example.com', subject: 'Re', date: '2026-12-03T00:00:00Z', text: 'yes' };
  const r = rs.classifyMessages([m, { ...m }], contacts);
  assert.equal(r.replies.length, 1);
  assert.equal(rs.classifyMessages([m], contacts, new Set(['m1'])).replies.length, 0);
});

test('reply sync: off unless REPLY_SYNC_ENABLED=true; country inboxes come from .env', () => {
  assert.equal(loadConfig({}, {}).replySync.enabled, false);
  const cfg = loadConfig({}, { REPLY_SYNC_ENABLED: 'true', REPLY_GMAIL_PK_USER: 'pk@gmail.com', REPLY_GMAIL_PK_PASS: 'abcd efgh ijkl mnop', REPLY_GMAIL_IN_USER: 'in@gmail.com' });
  assert.equal(cfg.replySync.enabled, true);
  assert.deepEqual(cfg.replyInboxes, { PK: { user: 'pk@gmail.com', pass: 'abcdefghijklmnop' } }, 'IN has no password: left out');
  let ticks = 0;
  const stop = rs.startReplySync({ config: { replySync: { enabled: false } }, db: { query: () => { ticks++; } } }, { everyMs: 1 });
  stop();
  assert.equal(ticks, 0);
});

test('reply sync: one Gmail reads every market, matched by the creator address, one reply per Message-ID', async () => {
  const cfg = loadConfig({}, { REPLY_SYNC_ENABLED: 'true', REPLY_GMAIL_USER: 'one@gmail.com', REPLY_GMAIL_PASS: 'abcd efgh ijkl mnop' });
  assert.deepEqual(cfg.replyInbox, { user: 'one@gmail.com', pass: 'abcdefghijklmnop' });
  assert.deepEqual(cfg.replyInboxes, {});
  const db = openDb(':memory:');
  const at = '2026-09-01T00:00:00Z';
  let i = 0;
  for (const [country, to] of [['PK', 'pk@example.com'], ['IN', 'in@example.com'], ['BD', 'bd@example.com']]) {
    i++;
    await db.exec('INSERT INTO channels (id, url, name, country, created_at) VALUES (?, ?, ?, ?, ?)', [`ch${i}`, `u${i}`, `C${i}`, country, at]);
    await db.exec("INSERT INTO emails (id, channel_id, to_email, status, sender_key, sent_at, created_at) VALUES (?, ?, ?, 'sent', 'env', '2026-09-02 10:00:00', ?)", [`e${i}`, `ch${i}`, to, at]);
  }
  // SMTP_USER is the same Gmail: read once, answering for every market.
  const config = { ...cfg, smtp: { host: 'smtp.gmail.com', user: 'One@gmail.com', pass: 'x' } };
  const opened = [];
  const reply = (id, from) => ({ messageId: id, from, subject: 'Re', date: '2026-09-05T00:00:00Z', text: 'ok' });
  const openInbox = async ({ user }) => {
    opened.push(user);
    return {
      fetchSince: async () => [reply('m1', 'pk@example.com'), reply('m2', 'BD@example.com'), reply('m2', 'bd@example.com'), reply('m3', 'stranger@example.com')],
      close: async () => {},
    };
  };
  const base = { db, config, secrets: { decrypt: () => ({}) }, llm: null, openInbox, log: { warn() {}, info() {} } };
  const accounts = await rs.senderAccounts(base);
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts[0].markets.sort(), ['BD', 'IN', 'PK']);
  const r = await rs.syncReplies({ ...base, now: new Date('2026-12-01T00:00:00Z') });
  assert.deepEqual([opened.length, r.replies], [1, 2]);
  const st = (await db.query("SELECT id, status FROM emails ORDER BY id")).rows.map(x => x.status);
  assert.deepEqual(st, ['replied', 'sent', 'replied']);
  assert.equal((await rs.syncReplies({ ...base, now: new Date('2026-12-02T00:00:00Z') })).replies, 0, 'already stored');
  const m = await rv.loadVerification(db);
  assert.deepEqual([m.live.PK.length, m.live.IN.length, m.live.BD.length], [1, 1, 1]);
});

test('reply sync: no look-back cap, country inboxes read every email of their country, first and last pass recorded, stale after 24 hours', async () => {
  const db = openDb(':memory:');
  const at = '2026-09-01T00:00:00Z';
  await db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('ch1', 'u1', 'C1', 'IN', ?)", [at]);
  await db.exec("INSERT INTO emails (id, channel_id, to_email, status, sender_key, sent_at, created_at) VALUES ('e1', 'ch1', 'late@example.com', 'sent', 'env', '2026-09-02 10:00:00', ?)", [at]);
  await setSetting(db, 'outreach', { sender_by_market: { PK: 'env', IN: null, BD: null } });
  const config = {
    smtp: { host: 'smtp.gmail.com', user: 'pk@gmail.com', pass: 'x' },
    replyInboxes: { IN: { user: 'in@gmail.com', pass: 'y' }, PK: { user: 'PK@gmail.com', pass: 'x' } },
    replySync: { enabled: true },
  };
  const seen = [];
  const openInbox = async ({ user }) => ({
    fetchSince: async (since, want) => {
      seen.push({ user, since: since.toISOString() });
      const m = { messageId: 'r1', from: 'late@example.com', subject: 'Re', date: '2026-11-21T00:00:00Z', text: 'yes' };
      return user === 'in@gmail.com' && want(m.from, m.subject) ? [m] : [];
    },
    close: async () => {},
  });
  const base = { db, config, secrets: { decrypt: () => ({}) }, llm: null, openInbox, log: { warn() {}, info() {} } };
  const accounts = await rs.senderAccounts(base);
  assert.deepEqual(accounts.map(a => [a.key, a.markets.sort()]), [['env', ['PK']], ['inbox-IN', ['IN']]], 'the PK inbox is the .env Gmail: read once');
  const r = await rs.syncReplies({ ...base, now: new Date('2026-12-01T00:00:00Z') });
  assert.equal(r.replies, 1, 'a reply 80 days after the email is still matched');
  assert.ok(seen.every(s => s.since === '2026-09-01T10:00:00.000Z'), 'from a day before the oldest email, not 30 days back');
  await rs.syncReplies({ ...base, now: new Date('2026-12-02T00:00:00Z') });
  const st = await rs.syncStatus(db);
  assert.deepEqual([st['inbox-IN'].first_ok_at, st['inbox-IN'].ok_at, st['inbox-IN'].markets], ['2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', ['IN']]);
  let h = await rs.syncHealth(base, new Date('2026-12-02T23:00:00Z'));
  assert.deepEqual(h.stale, []);
  h = await rs.syncHealth(base, new Date('2026-12-03T01:00:00Z'));
  assert.deepEqual(h.stale.sort(), ['env', 'inbox-IN']);
  h = await rs.syncHealth({ ...base, config: { ...config, replySync: { enabled: false } } }, new Date('2026-12-09T00:00:00Z'));
  assert.deepEqual([h.enabled, h.stale], [false, []], 'no warning while it is off');
  const m = await rv.loadVerification(db);
  assert.equal(m.live.IN.length, 1);
});

test('reply sync keeps reply text and analysis already stored (history is not overwritten, not re-read by the model)', async () => {
  const db = openDb(':memory:');
  const at = '2026-09-01T00:00:00Z';
  await db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('h1', 'uh1', 'H1', 'PK', ?)", [at]);
  await db.exec(`INSERT INTO emails (id, channel_id, to_email, status, sender_key, sent_at, reply_at, reply_text, reply_analysis, created_at)
    VALUES ('eh1', 'h1', 'old@example.com', 'replied', 'env', '2026-09-02 10:00:00', '2026-09-03 10:00:00', 'old text', '{"intent":"interested"}', ?)`, [at]);
  let calls = 0;
  const llm = { isConfigured: () => true, complete: async () => { calls++; return { text: '{}' }; } };
  const openInbox = async () => ({
    fetchSince: async () => [{ messageId: 'mh1', from: 'old@example.com', subject: 'Re', date: '2026-09-03T10:00:00Z', text: 'new text' }],
    close: async () => {},
  });
  const config = { replyInbox: { user: 'one@gmail.com', pass: 'x' }, replySync: { enabled: true } };
  const r = await rs.syncReplies({ db, config, secrets: { decrypt: () => ({}) }, llm, openInbox, now: new Date('2026-12-01T00:00:00Z'), log: { warn() {}, info() {} } });
  assert.equal(r.replies, 1);
  const e = await db.queryOne("SELECT reply_text, reply_at, reply_analysis FROM emails WHERE id = 'eh1'");
  assert.deepEqual([e.reply_text, e.reply_at, e.reply_analysis], ['old text', '2026-09-03 10:00:00', '{"intent":"interested"}']);
  assert.equal(calls, 0);
  assert.equal((await db.queryOne("SELECT COUNT(*) AS n FROM replies WHERE message_id = 'mh1'")).n, 1, 'the message itself is stored');
});

test('a dropped IMAP connection fails the pass, not the server, and says why', async () => {
  const { EventEmitter } = require('node:events');
  const client = Object.assign(new EventEmitter(), {
    connect: async () => {}, logout: async () => {},
    list: async () => { client.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })); throw Object.assign(new AggregateError([]), { code: 'ETIMEDOUT' }); },
  });
  const db = openDb(':memory:');
  await db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('x1', 'ux1', 'X1', 'IN', '2026-12-01T00:00:00Z')");
  await db.exec("INSERT INTO emails (id, channel_id, to_email, status, sent_at, created_at) VALUES ('ex1', 'x1', 'x@example.com', 'sent', '2026-12-02T00:00:00Z', '2026-12-01T00:00:00Z')");
  const config = { replyInbox: { user: 'one@gmail.com', pass: 'x' }, replySync: { enabled: true } };
  const r = await rs.syncReplies({ db, config, secrets: { decrypt: () => ({}) }, llm: null, openInbox: (a) => rs.openGmailInbox({ ...a, createClient: () => client }), log: { warn() {}, info() {} } });
  assert.deepEqual(r.errors.map(e => e.error), ['ETIMEDOUT']);
  assert.equal((await rs.syncStatus(db)).inbox.error, 'ETIMEDOUT');
});
