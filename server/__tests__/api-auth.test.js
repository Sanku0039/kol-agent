const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ADMIN } = require('./helpers');

let t;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

test('health is public', async () => {
  const r = await t.call('GET', '/health', undefined, { auth: false });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.demo_login, null);
});

test('API needs a token', async () => {
  const r = await t.call('GET', '/settings/status', undefined, { auth: false });
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'UNAUTHORIZED');
});

test('login → token → me', async () => {
  const bad = await t.call('POST', '/auth/login', { email: ADMIN.email, password: 'wrong' }, { auth: false });
  assert.equal(bad.status, 401);
  const ok = await t.call('POST', '/auth/login', ADMIN, { auth: false });
  assert.equal(ok.status, 200);
  const me = await fetch(`${t.base}/auth/me`, { headers: { authorization: `Bearer ${ok.body.token}` } }).then(r => r.json());
  assert.equal(me.user.email, ADMIN.email);
});

test('settings status reports what is configured, never the secrets', async () => {
  const r = await t.call('GET', '/settings/status');
  assert.equal(r.status, 200);
  assert.equal(r.body.youtube, true);
  assert.equal(r.body.encryption, true);
  assert.ok(!JSON.stringify(r.body).includes('yt-test-key'));
});

test('unknown API path is a JSON 404', async () => {
  const r = await t.call('GET', '/nope');
  assert.equal(r.status, 404);
});
