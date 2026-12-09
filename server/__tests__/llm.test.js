const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const { createLlm, costUsd } = require('../llm');
const { testConfig } = require('./helpers');

function fakeFetch(replies) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return {
      ok: r.status ? r.status < 400 : true,
      status: r.status || 200,
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
    };
  };
  fn.calls = calls;
  return fn;
}

const ok = (text, p = 100, c = 20) => ({ body: { model: 'deepseek-chat', choices: [{ message: { content: text } }], usage: { prompt_tokens: p, completion_tokens: c } } });

test('complete: sends an OpenAI-style request and returns text + usage', async () => {
  const db = openDb(':memory:');
  const f = fakeFetch([ok('{"score": 80}')]);
  const llm = createLlm({ config: testConfig(), db, fetchImpl: f });
  const r = await llm.complete({ system: 'sys', messages: [{ role: 'user', content: 'hi' }], maxTokens: 50, purpose: 'score' });
  assert.equal(r.text, '{"score": 80}');
  assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 20, cacheHitTokens: 0, cacheMissTokens: 100, costUsd: r.usage.costUsd });
  assert.equal(r.usage.costUsd, costUsd(r.model, 100, 20));
  assert.equal(f.calls[0].url, 'http://llm.invalid/v1/chat/completions');
  assert.equal(f.calls[0].headers.authorization, 'Bearer llm-test-key');
  assert.deepEqual(f.calls[0].body.messages, [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }]);
  assert.equal(f.calls[0].body.max_tokens, 50);
  const led = await db.query('SELECT * FROM llm_ledger');
  assert.equal(led.rows.length, 1);
  assert.equal(led.rows[0].purpose, 'score');
  assert.ok(led.rows[0].cost_usd > 0);
});

test('complete: identical prompt is served from cache at zero cost; cache:false skips it', async () => {
  const db = openDb(':memory:');
  const f = fakeFetch([ok('A'), ok('B')]);
  const llm = createLlm({ config: testConfig(), db, fetchImpl: f });
  const req = { system: 's', messages: [{ role: 'user', content: 'same' }] };
  assert.equal((await llm.complete(req)).text, 'A');
  const again = await llm.complete(req);
  assert.equal(again.text, 'A');
  assert.equal(again.cached, true);
  assert.equal(f.calls.length, 1);
  assert.equal((await llm.complete({ ...req, cache: false })).text, 'B');
  assert.equal(f.calls.length, 2);
  const spent = await db.queryOne('SELECT SUM(cost_usd) AS c, SUM(cached) AS hits FROM llm_ledger');
  assert.equal(spent.hits, 1);
});

test('complete: retries once on 429 / 5xx, not on 400', async () => {
  const db = openDb(':memory:');
  const llm = createLlm({ config: testConfig(), db, fetchImpl: fakeFetch([{ status: 429, body: 'slow down' }, ok('fine')]), retryDelayMs: 1 });
  assert.equal((await llm.complete({ messages: [{ role: 'user', content: 'x' }], cache: false })).text, 'fine');

  const f = fakeFetch([{ status: 400, body: 'bad request' }, ok('never')]);
  const llm2 = createLlm({ config: testConfig(), db, fetchImpl: f, retryDelayMs: 1 });
  await assert.rejects(llm2.complete({ messages: [{ role: 'user', content: 'y' }], cache: false }), /HTTP 400/);
  assert.equal(f.calls.length, 1);
});

test('complete: refuses without an API key', async () => {
  const llm = createLlm({ config: testConfig({ llm: { apiKey: '' } }), db: null, fetchImpl: fakeFetch([]) });
  assert.equal(llm.isConfigured(), false);
  await assert.rejects(llm.complete({ messages: [] }), e => e.code === 'LLM_NOT_CONFIGURED');
});

test('costUsd: keeps fractions of a cent', () => {
  // 16.8k in + 4.1k out on deepseek-chat ≈ $0.009
  const c = costUsd('deepseek-chat', 16800, 4100, {});
  assert.ok(c > 0.008 && c < 0.01, String(c));
  assert.equal(costUsd('unknown-model', 1000, 1000, {}), 0);
});

test('costUsd: LLM_PRICE_INPUT / _OUTPUT (US cents per 1M tokens) win when set', () => {
  const env = { LLM_PRICE_INPUT: '30', LLM_PRICE_OUTPUT: '120' };
  // A model name the table does not know, as DeepSeek sometimes answers.
  assert.equal(costUsd('deepseek-flash', 1_000_000, 1_000_000, env), 1.5);
  assert.equal(costUsd('deepseek-chat', 1_000_000, 0, env), 0.3);
  assert.equal(costUsd('unknown-model', 1000, 1000, { LLM_PRICE_INPUT: '30' }), 0, 'both or neither');
});

test('dailySpend groups the ledger by day', async () => {
  const db = openDb(':memory:');
  const llm = createLlm({ config: testConfig(), db, fetchImpl: fakeFetch([]) });
  await db.exec("INSERT INTO llm_ledger (at, model, cost_usd, input_tokens, output_tokens) VALUES ('2026-12-01T10:00:00Z', 'm', 0.01, 10, 1), ('2026-12-01T11:00:00Z', 'm', 0.02, 10, 1), ('2026-12-02T10:00:00Z', 'm', 0.5, 5, 5)");
  const rows = await llm.dailySpend(7, new Date('2026-12-03T00:00:00Z'));
  assert.deepEqual(rows.map(r => [r.day, Math.round(r.cost_usd * 100), r.calls]), [['2026-12-01', 3, 2], ['2026-12-02', 50, 1]]);
});

const withLlm = (llm) => { const c = testConfig(); c.llm = { ...c.llm, ...llm }; return c; };

test('monthly cap: a call is refused once this month\'s ledger reaches LLM_MONTHLY_CAP_USD, before any request', async () => {
  const db = openDb(':memory:');
  const now = () => new Date('2026-12-15T10:00:00Z');
  const cfg = withLlm({ monthlyCapUsd: 1 });
  // Last month's spend does not count; this month's does.
  await db.exec("INSERT INTO llm_ledger (at, purpose, model, input_tokens, output_tokens, cost_usd, cached) VALUES ('2026-11-30T23:00:00Z', 'score', 'deepseek-chat', 0, 0, 5, 0)");
  const f = fakeFetch([ok('a')]);
  const llm = createLlm({ config: cfg, db, fetchImpl: f, now });
  await llm.complete({ messages: [{ role: 'user', content: 'x' }], cache: false });
  assert.equal(f.calls.length, 1);
  await db.exec("INSERT INTO llm_ledger (at, purpose, model, input_tokens, output_tokens, cost_usd, cached) VALUES ('2026-12-02T00:00:00Z', 'score', 'deepseek-chat', 0, 0, 1, 0)");
  await assert.rejects(llm.complete({ messages: [{ role: 'user', content: 'y' }], cache: false }), (e) => e.code === 'LLM_BUDGET_EXHAUSTED');
  assert.equal(f.calls.length, 1, 'no request was sent');
  assert.ok((await llm.monthSpend()) >= 1);
});

test('monthly cap: fails closed for a model with no price; an unpriced answering model is booked at the asked model\'s price', async () => {
  const db = openDb(':memory:');
  const unknown = createLlm({ config: withLlm({ model: 'mystery-model', monthlyCapUsd: 5 }), db, fetchImpl: fakeFetch([ok('a')]) });
  await assert.rejects(unknown.complete({ messages: [{ role: 'user', content: 'x' }] }), (e) => e.code === 'LLM_PRICE_UNKNOWN');
  // DeepSeek may answer as another name: the cost still counts.
  const f = fakeFetch([{ body: { model: 'deepseek-v9-preview', choices: [{ message: { content: 'b' } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } } }]);
  const llm = createLlm({ config: withLlm({ monthlyCapUsd: 5 }), db, fetchImpl: f });
  await llm.complete({ messages: [{ role: 'user', content: 'x' }], cache: false });
  const row = await db.queryOne("SELECT model, cost_usd FROM llm_ledger WHERE model = 'deepseek-v9-preview'");
  assert.equal(row.cost_usd, costUsd('deepseek-chat', 1000, 100));
});

test('monthly cap: always on, 20 USD when unset, zero or invalid', () => {
  const { loadConfig } = require('../config');
  assert.equal(loadConfig({}, {}).llm.monthlyCapUsd, 20);
  assert.equal(loadConfig({}, { LLM_MONTHLY_CAP_USD: '0' }).llm.monthlyCapUsd, 20);
  assert.equal(loadConfig({}, { LLM_MONTHLY_CAP_USD: 'lots' }).llm.monthlyCapUsd, 20);
  assert.equal(loadConfig({}, { LLM_MONTHLY_CAP_USD: '7.5' }).llm.monthlyCapUsd, 7.5);
});

test('prefix cache: hit tokens billed at the hit price, kept apart in the ledger', async () => {
  const env = { LLM_PRICE_INPUT: '30', LLM_PRICE_OUTPUT: '120', LLM_PRICE_INPUT_CACHE_HIT: '0.6' };
  // 1M input of which 800k from the cache, no output: 200k × $0.30 + 800k × $0.006.
  assert.equal(Math.round(costUsd('deepseek-flash', 1_000_000, 0, env, 800_000) * 1e6), 64_800);
  // No hit price given: a hit is billed like a miss.
  assert.equal(costUsd('x', 1_000_000, 0, { LLM_PRICE_INPUT: '30', LLM_PRICE_OUTPUT: '120' }, 800_000), 0.3);
  const db = openDb(':memory:');
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ model: 'deepseek-flash', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 } }) });
    const llm = createLlm({ config: { llm: { apiKey: 'k', baseUrl: 'http://x', model: 'deepseek-flash', monthlyCapUsd: 3 } }, db, fetchImpl, retryDelayMs: 0 });
    const r = await llm.complete({ system: 's', messages: [{ role: 'user', content: 'u' }], cache: false, purpose: 'score' });
    assert.deepEqual([r.usage.cacheHitTokens, r.usage.cacheMissTokens], [900, 100]);
    const row = await db.queryOne('SELECT cache_hit_tokens, cache_miss_tokens, cost_usd FROM llm_ledger');
    assert.deepEqual([row.cache_hit_tokens, row.cache_miss_tokens], [900, 100]);
    assert.equal(row.cost_usd, costUsd('deepseek-flash', 1000, 10, env, 900));
    assert.equal(r.usage.costUsd, row.cost_usd);
  } finally {
    for (const k of Object.keys(env)) if (k in saved) process.env[k] = saved[k]; else delete process.env[k];
  }
});
