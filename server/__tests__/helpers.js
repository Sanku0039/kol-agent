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

/**
 * A YouTube client that serves canned channels. `channels` is a list of
 * { id, title, description, country, subs, views, videos, keyword, uploads }.
 */
/**
 * A YouTube client over a list of channels: a search returns those whose
 * `keyword` is in the query. With `pageSize`, searchPage splits them into
 * pages (tokens 't2', 't3', ...); `badTokens` are refused like an expired token.
 */
function fakeYouTube(channels, { quota, pageSize = 0, badTokens = [] } = {}) {
  const calls = { search: 0, channels: 0, playlistItems: 0, pages: [] };
  const book = (ep) => { calls[ep]++; if (quota) quota.record(ep, 1); };
  const matching = (q) => channels.filter(c => !c.keyword || q.includes(c.keyword)).map(c => c.id);
  return {
    calls,
    quota,
    isConfigured: () => true,
    async search({ q }) {
      book('search');
      return matching(q);
    },
    async searchPage({ q, pageToken }) {
      book('search');
      calls.pages.push([q, pageToken || null]);
      if (pageToken && badTokens.includes(pageToken)) {
        const e = new Error('YouTube search: The request specifies an invalid page token.');
        e.code = 'INVALID_PAGE_TOKEN';
        throw e;
      }
      const all = matching(q);
      if (!pageSize) return { ids: all, nextPageToken: null };
      const page = pageToken ? Number(pageToken.slice(1)) : 1;
      const ids = all.slice((page - 1) * pageSize, page * pageSize);
      return { ids, nextPageToken: page * pageSize < all.length ? `t${page + 1}` : null };
    },
    async channels(ids, parts = ['snippet', 'statistics']) {
      book('channels');
      return channels.filter(c => ids.includes(c.id)).map(c => ({
        id: c.id,
        snippet: { title: c.title, description: c.description || '', country: c.country },
        statistics: { subscriberCount: String(c.subs ?? 50000), viewCount: String(c.views ?? 2000000), videoCount: String(c.videos ?? 100) },
        contentDetails: parts.includes('contentDetails') ? { relatedPlaylists: { uploads: `UU${c.id}` } } : undefined,
      }));
    },
    async playlistItems(playlistId) {
      book('playlistItems');
      const c = channels.find(x => `UU${x.id}` === playlistId);
      return (c?.uploads || []).map(u => ({ title: u.title, description: u.description || '' }));
    },
  };
}

/** An LLM whose answer depends on which prompt it is given. */
function fakeLlm(answer) {
  const calls = [];
  return {
    calls,
    model: 'deepseek-chat',
    isConfigured: () => true,
    costUsd: (model, i, o) => ((i || 0) * 0.27 + (o || 0) * 1.1) / 1e6,
    async complete(args) {
      calls.push(args);
      const text = await answer(args, calls.length);
      return { text, model: 'deepseek-chat', usage: { inputTokens: 1000, outputTokens: 200 } };
    },
    async dailySpend() { return []; },
  };
}

/** Which of our prompts this is, from its system text. */
function promptKind(args) {
  const s = String(args.system || '');
  if (s.includes('You screen YouTube creators')) return 'review';
  if (s.includes('You are a translator')) return 'translate';
  if (s.includes('first outreach message')) return 'draft';
  if (s.includes("reply to a brand's first outreach email")) return 'reply';
  return 'other';
}

module.exports = { ADMIN, testConfig, startTestApp, fakeYouTube, fakeLlm, promptKind };
