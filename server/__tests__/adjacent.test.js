const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, fakeYouTube, fakeLlm, promptKind } = require('./helpers');
const { TOPICS, options } = require('../adjacent');
const { validateKeyword } = require('../keyword-agent');
const { keywordAgentAnswer } = require('../demo-data');

const games = TOPICS[0];
const trial = (topic = games.id) => ({ tool: 'search_adjacent', args: { topic }, reason: 'These players try new apps.' });
const finish = { tool: 'finish', args: {} };
const channels = (n, keyword = games.PK) => Array.from({ length: n }, (_, i) => ({
  id: 'UCtrial' + i, title: 'Game guide ' + i, keyword, country: 'PK',
  description: 'Casual game reviews. Contact player' + i + '@creator.test',
}));

async function setup(t, { pool = [], script, settings = {}, pageSize = 0 } = {}) {
  let drafts = 0;
  const llm = fakeLlm(args => {
    if (args.purpose === 'keyword_agent') {
      const turn = args.messages.filter(m => m.role === 'assistant').length;
      return JSON.stringify(script ? script[turn] || finish : keywordAgentAnswer(args.messages));
    }
    if (promptKind(args) === 'draft') drafts++;
    return JSON.stringify({ score: 75, reasons: ['fit'], risks: [], audience_language: 'urdu', pitch_angle: 'demo' });
  });
  const app = await startTestApp({ overrides: { llm } });
  t.after(() => app.close());
  const { db, quota } = app.deps;
  const youtube = fakeYouTube(pool, { quota, pageSize });
  app.deps.youtube = youtube;
  await app.call('PUT', '/agent/settings', { market: 'PK', keywords: ['core'], keyword_agent_enabled: true, ...settings });
  await app.call('PUT', '/outreach/settings', { send_markets: ['PK'], auto_send_by_market: { PK: true } });
  const read = async id => (await app.call('GET', '/agent/runs/' + id)).body;
  const run = async (body = {}) => {
    const res = await app.call('POST', '/agent/runs', body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await app.deps.tasks.idle();
    const row = await read(res.body.id);
    assert.equal(row.status, 'done', row.error);
    return { ...row, plan: row.steps[0].detail };
  };
  return { db, run, read, youtube, call: app.call, drafts: () => drafts };
}

test('trial menu: every local seed passes validation; unknown, pending, dry and promising pages are distinct', () => {
  for (const topic of TOPICS) for (const market of ['PK', 'IN', 'BD']) {
    assert.ok(validateKeyword(topic[market], market).ok, topic[market]);
  }
  const now = new Date('2026-01-03T12:00Z');
  const choose = e => options('PK', new Map([[games.PK.toLowerCase(), [{ adjacent: true, at: now.toISOString(), ...e }]]]),
    { now, cooldownMs: 86400000, blocked: () => false }).find(o => o.id === games.id);
  assert.equal(choose({ pending: true, qualified: 2 }), undefined);
  assert.equal(choose({ qualified: 0 }), undefined);
  assert.ok(choose({ qualified: 0, at: '2026-01-01T12:00Z' }));
  assert.deepEqual(choose({ page: 1, new: 4, qualified: 2, r0: 0.25 }).last, { page: 1, new: 4, qualified: 2, r0: 0.25 });
});

test('two consecutive low fixed yields offer one trial in the same market, without touching the fixed budget', async t => {
  const { run } = await setup(t, { pool: channels(3) });
  assert.equal((await run()).plan.adjacent, undefined);
  assert.equal((await run()).plan.adjacent, undefined);
  assert.equal((await run({ market: 'IN' })).plan.adjacent, undefined);
  const r = await run();
  const a = r.plan.adjacent;
  assert.equal(a.trigger, 'low_yield');
  assert.deepEqual(a.evidence, [{ new: 0, units: 100 }, { new: 0, units: 100 }]);
  assert.equal(a.status, 'searched');
  assert.equal(a.keyword, games.PK);
  assert.equal(r.plan.explore_units, 101);
  assert.ok(r.plan.units <= r.plan.budget.agent.units);
  assert.deepEqual(r.steps[1].detail.arms.fixed.keywords, ['core']);
  assert.equal(r.steps[1].detail.arms.fixed.units, 100);
});

test('a failed fixed lookup, a partial run or a productive baseline breaks the low-yield streak', async t => {
  const { db, run } = await setup(t, { script: [finish] });
  const a = await run();
  const b = await run();
  const { lowYield } = require('../adjacent');
  const signal = () => lowYield(db, 'PK', 'next', 2);
  assert.ok(signal());
  await db.exec("UPDATE searches SET error = 'network' WHERE id = ?", [b.search_id]);
  assert.equal(signal(), null);
  await db.exec("UPDATE searches SET error = NULL, status = 'partial' WHERE id = ?", [b.search_id]);
  assert.equal(signal(), null);
  await db.exec("UPDATE searches SET status = 'complete' WHERE id = ?", [b.search_id]);
  await db.exec("UPDATE agent_runs SET steps = json_set(steps, '$[1].detail.arms.fixed.new', 2) WHERE id = ?", [a.id]);
  assert.equal(signal(), null);
});

test('one-shot trial: only offered topics, with a reason, one slot, no promotion or ordinary history replay', async t => {
  const script = [
    trial('unknown'), { ...trial(), reason: '' },
    { tool: 'search', args: { keyword: 'core variation' } },
    trial(), trial('study'),
    { tool: 'search', args: { keyword: games.PK } },
    { tool: 'add_keyword', args: { keyword: games.PK, reason: 'many channels' } },
    finish,
  ];
  const { run, youtube, call } = await setup(t, { pool: channels(2), script });
  const r = await run({ try_adjacent: true });
  assert.deepEqual(r.plan.decisions.map(d => d.refused || null), [
    'adjacent_topic', 'no_reason', 'adjacent_first', null, 'adjacent_closed', 'adjacent_reserved', 'adjacent_reserved', null,
  ]);
  assert.equal(r.plan.adjacent.trigger, 'manual');
  assert.equal(r.plan.adds, 0);
  assert.equal(r.plan.searched.length, 1);
  assert.equal(r.plan.searched[0].topic, games.id);
  assert.equal(r.plan.adjacent.outcome.qualified.length, 2);
  const next = await run();
  assert.equal(next.plan.adjacent, undefined);
  assert.equal(next.plan.decisions[0].refused, 'adjacent_closed');
  assert.equal(youtube.calls.pages.filter(([k]) => k === games.PK).length, 1);
  const ov = await call('GET', '/agent/overview');
  assert.equal(ov.body.runs[1].steps[0].detail.adjacent.outcome.new, 2);
});

test('queued trial leads remain review-only across runs, then supply real page feedback', async t => {
  const { run, read, db, drafts } = await setup(t, {
    pool: channels(12), pageSize: 8, settings: { max_new: 5 }, script: [trial(), finish],
  });
  const first = await run({ try_adjacent: true });
  assert.equal(first.plan.adjacent.outcome.pending, 3);
  assert.equal(first.plan.adjacent.outcome.scored, 5);
  assert.equal(first.steps[4].detail.not_drafted.adjacent_review, 5);
  const second = await run({ try_adjacent: true });
  assert.equal(second.plan.decisions[0].refused, 'adjacent_topic');
  const updated = (await read(first.id)).steps[0].detail.adjacent.outcome;
  assert.equal(updated.pending, 0);
  assert.equal(updated.qualified.length, 8);
  const third = await run({ try_adjacent: true });
  assert.equal(third.plan.adjacent.options.find(o => o.id === games.id).last.qualified, 8);
  assert.equal(third.plan.searched[0].page, 2);
  assert.equal(third.plan.adjacent.outcome.new, 4);
  assert.equal(drafts(), 0);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM emails').get().n, 0);
});

test('a failed trial search is retriable, not evidence of poor fit', async t => {
  const { run, youtube } = await setup(t, { pool: channels(3), script: [trial()] });
  const searchPage = youtube.searchPage;
  youtube.searchPage = async p => {
    const result = await searchPage(p);
    if (p.q === games.PK) throw new Error('offline');
    return result;
  };
  const first = await run({ try_adjacent: true });
  assert.equal(first.plan.adjacent.status, 'failed');
  youtube.searchPage = searchPage;
  const second = await run({ try_adjacent: true });
  assert.equal(second.plan.adjacent.options.find(o => o.id === games.id).last, null);
  assert.equal(second.plan.adjacent.status, 'searched');
  assert.equal(second.plan.adjacent.outcome.new, 3);
});

test('trials respect agent opt-out, budget and the human list', async t => {
  const { run, call } = await setup(t, { settings: { keyword_agent_enabled: false }, script: [trial()] });
  assert.equal((await call('POST', '/agent/runs', { try_adjacent: true })).status, 400);
  await call('PUT', '/agent/settings', { keyword_agent_enabled: true, run_quota_budget: 200 });
  const small = await run({ try_adjacent: true });
  assert.equal(small.plan.adjacent.status, 'no_budget');
  assert.equal(small.plan.units, 0);
  await call('PUT', '/agent/settings', { run_quota_budget: 1000, keywords: [games.PK] });
  const fixed = await run({ try_adjacent: true });
  assert.equal(fixed.plan.decisions[0].refused, 'adjacent_topic');
  assert.ok(!fixed.plan.adjacent.options.some(o => o.id === games.id));
});
