// The model unavailable (HTTP 402: no balance, or this month's cap reached):
// a run stops at the score step as llm_unavailable, its channels go back on
// the queue unscored, and nothing is tiered from the rule score.
const test = require('node:test');
const assert = require('node:assert/strict');
const agent = require('../agent');
const { isUnavailable } = require('../llm');
const { startTestApp, fakeYouTube, fakeLlm, promptKind } = require('./helpers');

const KW = 'earning cash';
const chans = (n) => Array.from({ length: n }, (_, i) => ({
  id: `UCcash${i}`, title: `cash ${i}`, country: 'PK', keyword: KW, description: `mail cash${i}@creators.test`,
}));
const paymentRequired = () => {
  const e = new Error('LLM HTTP 402: {"error":{"message":"Insufficient Balance"}}');
  e.status = 402;
  e.code = 'LLM_PAYMENT_REQUIRED';
  return e;
};

async function app(llm) {
  const t = await startTestApp({ overrides: { llm } });
  t.deps.youtube = fakeYouTube(chans(6), { quota: t.deps.quota });
  await agent.saveAgentSettings(t.deps.db, { market: 'PK', keywords: [KW], max_new: 30 });
  const run = async () => {
    const r = await agent.startRun(t.deps, 'manual', 'PK');
    await r.done;
    return agent.runRow(await t.deps.db.queryOne('SELECT * FROM agent_runs WHERE id = ?', [r.id]));
  };
  return { t, db: t.deps.db, run };
}

test('isUnavailable: a 402 and the monthly cap, not other failures', () => {
  assert.equal(isUnavailable(paymentRequired()), true);
  assert.equal(isUnavailable(Object.assign(new Error('cap'), { code: 'LLM_BUDGET_EXHAUSTED' })), true);
  assert.equal(isUnavailable(Object.assign(new Error('x'), { status: 402 })), true);
  assert.equal(isUnavailable(Object.assign(new Error('x'), { status: 400, code: 'LLM_HTTP_ERROR' })), false);
  assert.equal(isUnavailable(new Error('LLM returned non-JSON')), false);
});

test('a 402 while scoring: the run stops as llm_unavailable, channels back on the queue, no rule-score tier, no draft', async () => {
  let reviews = 0;
  const llm = fakeLlm((args) => {
    if (promptKind(args) === 'review') { reviews++; throw paymentRequired(); }
    return '{}';
  });
  const { t, db, run } = await app(llm);
  try {
    const r = await run();
    assert.equal(r.status, 'llm_unavailable');
    const score = r.steps.find(s => s.key === 'score');
    assert.equal(score.status, 'stopped');
    assert.equal(score.detail.llm_unavailable.code, 'LLM_PAYMENT_REQUIRED');
    assert.equal(score.detail.requeued, 6);
    assert.ok(r.steps.filter(s => ['draft', 'send'].includes(s.key)).every(s => s.status === 'skipped'));
    // It stopped calling after the first refusals (at most one per worker in flight).
    assert.ok(reviews <= 4, `${reviews} review calls`);
    // Unscored, not 'error': an error row would fall back to the rule score's tier.
    assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM scores').get().n, 0);
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM score_history WHERE status = 'error'").get().n, 0);
    // Back on the queue for the next run, with the keyword that found them.
    const q = db.raw.prepare('SELECT COUNT(*) AS n FROM channels WHERE queued_at IS NOT NULL AND found_keyword = ?').get(KW).n;
    assert.equal(q, 6);
    assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM emails').get().n, 0);
  } finally { await t.close(); }
});

test('the monthly cap already reached: stopped before any scoring call', async () => {
  const llm = { ...fakeLlm(() => { throw new Error('must not be called'); }), monthlyCap: 20, monthSpend: async () => 20.5 };
  const { t, db, run } = await app(llm);
  try {
    const r = await run();
    assert.equal(r.status, 'llm_unavailable');
    assert.equal(r.steps.find(s => s.key === 'score').detail.llm_unavailable.code, 'LLM_BUDGET_EXHAUSTED');
    assert.equal(llm.calls.filter(c => promptKind(c) === 'review').length, 0);
    assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM channels WHERE queued_at IS NOT NULL').get().n, 6);
  } finally { await t.close(); }
});

test('a channel scored before keeps its score when a later rescoring hits a 402', async () => {
  let fail = false;
  const llm = fakeLlm((args) => {
    if (promptKind(args) !== 'review') return '{}';
    if (fail) throw paymentRequired();
    return JSON.stringify({ score: 81, reasons: ['r'], risks: [], audience_language: 'urdu', pitch_angle: 'p' });
  });
  const { t, db } = await app(llm);
  try {
    await db.exec("INSERT INTO channels (id, youtube_id, url, name, country, subscribers, rule_score, created_at) VALUES ('c1', 'UCc1', 'u', 'n', 'PK', 5000, 90, '2026-12-01T00:00:00Z')");
    const rows = await require('../channels').candidatesByIds(db, ['c1']);
    let r = await t.deps.reviewChannels(rows, { evidence: {} });
    assert.equal(r.reviewed, 1);
    fail = true;
    r = await t.deps.reviewChannels(rows, { evidence: {} });
    assert.equal(r.unavailable.code, 'LLM_PAYMENT_REQUIRED');
    assert.deepEqual(r.not_scored, ['c1']);
    assert.deepEqual(db.raw.prepare('SELECT status, score FROM scores WHERE channel_id = ?').get('c1'), { status: 'done', score: 81 });
  } finally { await t.close(); }
});
