/**
 * Test helpers: an app on an in-memory database, and a fetch wrapper that
 * logs in first. Not a test file itself (no .test.js suffix).
 */
const crypto = require('crypto');
const { loadConfig } = require('../config');
const { buildDeps } = require('../container');
const { createApp } = require('../app');
const { openDb } = require('../db');

const ADMIN = { email: 'admin@example.com', password: 'secret-pass' };

function testConfig(extra = {}) {
  return loadConfig({
    admin: ADMIN,
    sessionSecret: 'test-secret',
    mailboxKey: crypto.randomBytes(32).toString('base64'),
    background: false,
    clientDist: null,
    youtube: { apiKey: 'yt-test-key', dailyQuota: 10000 },
    llm: { apiKey: 'llm-test-key', baseUrl: 'http://llm.invalid/v1', model: 'deepseek-chat' },
    smtp: { host: 'smtp.gmail.com', port: 465, user: '', pass: '' },
    ...extra,
  }, {});
}

/** Start the app on a free port. Returns { base, deps, call, close }. */
async function startTestApp({ config, overrides } = {}) {
  const cfg = config || testConfig();
  const deps = buildDeps(cfg, { db: openDb(':memory:'), ...(overrides || {}) });
  const app = createApp(deps);
  const server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const token = deps.auth.issue(ADMIN.email);
  async function call(method, path, body, { auth = true } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(auth ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: res.status, body: json };
  }
  return {
    base,
    deps,
    call,
    close: () => new Promise(r => { server.close(() => { deps.db.close(); r(); }); }),
  };
}

module.exports = { ADMIN, testConfig, startTestApp };
