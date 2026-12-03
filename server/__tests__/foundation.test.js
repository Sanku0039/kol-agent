const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { openDb } = require('../db');
const { createAuth } = require('../auth');
const { createSecrets } = require('../secrets');
const { getSetting, setSetting, patchSetting } = require('../settings');
const { loadConfig } = require('../config');

test('db: schema is created and the promise API works', async () => {
  const db = openDb(':memory:');
  const tables = (await db.query("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map(r => r.name);
  for (const t of ['channels', 'searches', 'channel_contacts', 'scores', 'drafts', 'emails', 'replies', 'mailboxes',
    'deals', 'deal_weeks', 'import_batches', 'agent_runs', 'quota_ledger', 'llm_ledger', 'llm_cache', 'settings']) {
    assert.ok(tables.includes(t), `missing table ${t}`);
  }
  const r = await db.exec("INSERT INTO settings (key, value) VALUES ('a', '1')");
  assert.equal(r.changes, 1);
  assert.deepEqual(await db.queryOne('SELECT value FROM settings WHERE key = ?', ['a']), { value: '1' });
  assert.equal(await db.queryOne('SELECT value FROM settings WHERE key = ?', ['missing']), null);
  db.close();
});

test('db: a failed transaction rolls back', async () => {
  const db = openDb(':memory:');
  await assert.rejects(db.transaction(async (tx) => {
    await tx.exec("INSERT INTO settings (key, value) VALUES ('x', '1')");
    throw new Error('boom');
  }), /boom/);
  assert.equal(await db.queryOne("SELECT * FROM settings WHERE key = 'x'"), null);
  await db.transaction(async (tx) => { await tx.exec("INSERT INTO settings (key, value) VALUES ('y', '1')"); });
  assert.ok(await db.queryOne("SELECT * FROM settings WHERE key = 'y'"));
  db.close();
});

test('settings: JSON values, patch merges, bad JSON reads as fallback', async () => {
  const db = openDb(':memory:');
  assert.deepEqual(await getSetting(db, 'agent', { a: 1 }), { a: 1 });
  await setSetting(db, 'agent', { market: 'PK' });
  await patchSetting(db, 'agent', { max_new: 10 });
  assert.deepEqual(await getSetting(db, 'agent'), { market: 'PK', max_new: 10 });
  await db.exec("UPDATE settings SET value = 'not json' WHERE key = 'agent'");
  assert.deepEqual(await getSetting(db, 'agent', {}), {});
  db.close();
});

test('auth: right login gets a token that verifies; wrong ones do not', () => {
  const auth = createAuth({ email: 'me@example.com', password: 'pw-123456', secret: 's' });
  assert.equal(auth.login('me@example.com', 'nope').ok, false);
  assert.equal(auth.login('other@example.com', 'pw-123456').ok, false);
  const ok = auth.login(' ME@example.com ', 'pw-123456');
  assert.equal(ok.ok, true);
  assert.equal(auth.verify(ok.token).sub, 'me@example.com');
  assert.equal(auth.verify(ok.token + 'x'), null);
  assert.equal(auth.verify('garbage'), null);
  // Expired
  const old = auth.issue('me@example.com', Date.now() - 30 * 24 * 3600 * 1000);
  assert.equal(auth.verify(old), null);
  // Another server's secret
  const other = createAuth({ email: 'me@example.com', password: 'pw-123456', secret: 't' });
  assert.equal(other.verify(ok.token), null);
});

test('auth: no admin configured means nobody can log in', () => {
  const auth = createAuth({ email: '', password: '', secret: 's' });
  assert.deepEqual(auth.login('', ''), { ok: false, code: 'NOT_CONFIGURED' });
});

test('secrets: round trip, tamper detected, no key refuses', () => {
  const s = createSecrets(crypto.randomBytes(32).toString('base64'));
  const enc = s.encrypt({ smtp_user: 'a@gmail.com', smtp_pass: 'abcd efgh' });
  assert.match(enc, /^v1:/);
  assert.ok(!enc.includes('abcd'));
  assert.deepEqual(s.decrypt(enc), { smtp_user: 'a@gmail.com', smtp_pass: 'abcd efgh' });
  const bad = enc.slice(0, -4) + (enc.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  assert.throws(() => s.decrypt(bad));
  const none = createSecrets('');
  assert.equal(none.usable, false);
  assert.throws(() => none.encrypt({}), e => e.code === 'NO_ENCRYPTION_KEY');
});

test('config: defaults and overrides', () => {
  const c = loadConfig({ port: 9000 }, { OPENAI_BASE_URL: 'https://x.example/v1/', YOUTUBE_QUOTA_DAILY: '5000' });
  assert.equal(c.port, 9000);
  assert.equal(c.llm.baseUrl, 'https://x.example/v1');
  assert.equal(c.llm.model, 'deepseek-chat');
  assert.equal(c.youtube.dailyQuota, 5000);
  const d = loadConfig({}, {});
  assert.equal(d.llm.baseUrl, 'https://api.deepseek.com/v1');
});
