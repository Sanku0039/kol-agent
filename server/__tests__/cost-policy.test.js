const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const { nowIso } = require('../util');
const policy = require('../cost-policy');
const rank = require('../ranking');
const weekly = require('../weekly-feedback');
const notices = require('../policy-notices');
const sp = require('../scoring-proposals');

function setup(t, goal = 'growth') {
  const db = openDb();
  t.after(() => db.close());
  policy.configure(db, 'PK', goal, { monthly_cap: 10000000, unit_limit: 2000, min_creators: 5 });
  return db;
}

function place(db, id, cost, users, snapshot = {}, opts = {}) {
  const { tier = 'P1', goal = 'growth', signed = new Date(Date.now() - 29 * 86400000).toISOString(),
    settled = nowIso(), views = null } = opts;
  const due = new Date(Date.parse(signed) + 28 * 86400000).toISOString();
  db.raw.prepare("INSERT INTO channels(id,url,name,country,created_at) VALUES(?,?,?,'PK',?)").run(id, id, id, signed);
  db.raw.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,quote,snapshot,signed_at,due_at,cost,users,views,settled_at)
    VALUES(?,?,'PK',?,?,100,?,?,?,?,?,?,?)`).run(id, id, tier, goal, JSON.stringify(snapshot), signed, due, cost, users, views, settled);
}

test('strict improvement, missing and zero outcomes, and dated conversion', () => {
  const points = (users, cost = 60000) => [
    { week: 1, date: '2026-10-08', users: 10, cost: 40000 },
    { week: 2, date: '2026-10-15', users, cost },
  ];
  assert.equal(weekly.evaluate(points(20), 2000, true)[1].paused, true);
  assert.equal(weekly.evaluate(points(20, 59999), 2000, true)[1].paused, false);
  assert.equal(weekly.evaluate(points(null), 2000, true)[1].paused, true);
  assert.equal(weekly.evaluate(points(0), 2000, false)[1].paused, false);
  assert.equal(weekly.evaluate(points(0), 2000, true)[1].paused, true);
  const d = { deal_date: '2026-10-01', currency: 'PKR', prepay_pkr: 4100 };
  const w = { seq: 1, round: 1, counted: 1, pay_date: '2026-10-08', amount_pkr: 2100, users_cumulative: 0 };
  const rates = [{ currency: 'PKR', effective_date: w.pay_date, rate: 42 }];
  assert.equal(weekly.series(d, [w], rates, w.pay_date).cost, 15000);
  for (const change of [{ counted: 0 }, { estimated: 1 }, { round: 2 }, { seq: 2 }, { pay_date: '2026-10-09' }]) {
    assert.equal(weekly.series(d, [{ ...w, ...change }], rates, w.pay_date), null);
  }
});

test('delay curves use only distinct earlier peers of the same topic, tier and duration, including losses', () => {
  const pool = Array.from({ length: 9 }, (_, i) => ({
    channel_id: 'c' + i, tier: i === 6 ? 'P2' : 'P1', topic: i === 7 ? 'other' : 'games',
    periods: [1, 3, 7, 10].map(users => ({ users: i === 5 ? 0 : users, cost: 1000, date: i === 8 ? '2026-03-02' : '2025-01-01' })),
  }));
  const result = weekly.baseline([...pool, pool[0]], { channel_id: 'new', tier: 'P1', signed_at: '2026-01-01' }, 'games', 4);
  assert.equal(result.n, 6);
  assert.equal(result.zero, 1);
  assert.deepEqual(result.curve.map(r => r.share), [0.1, 0.3, 0.7, 1]);
  assert.equal(result.curve[0].cpa, 1200);
});

test('5 severe outliers and 15 slight overruns in 100 creators do not stop a healthy portfolio', async t => {
  const db = setup(t);
  for (let i = 0; i < 100; i++) place(db, 'x' + i, i < 5 ? 8000 : i < 20 ? 2100 : 1200, 1);
  await policy.cycle(db, 'PK');
  const report = policy.report(db, 'PK', 'growth');
  assert.equal(report.results[0].unit_cost, 1675);
  assert.equal(report.holds.length, 0);
  assert.ok(report.notices.every(r => r.level !== 'critical'));
});

test('a 40 CNY promoted cohort is fenced at a blended 14.8, with no rollback on insufficient controls', async t => {
  const db = setup(t);
  db.raw.prepare(`INSERT INTO ranking_versions(market,goal,tier,weights,evidence,at)
    VALUES('PK','growth','P1','[40,40,20]','{}',?)`).run(nowIso());
  for (let i = 0; i < 5; i++) place(db, 'up' + i, 80000, 20, { origin: 'P3', rank_experiment: 1, rank_arm: 'treatment' });
  for (let i = 0; i < 5; i++) place(db, 'base' + i, 216000, 180);
  await policy.cycle(db, 'PK');
  await policy.cycle(db, 'PK');
  const result = policy.report(db, 'PK', 'growth');
  assert.equal(result.results[0].unit_cost, 1480);
  assert.equal(result.holds.length, 1);
  assert.equal(result.holds[0].scope, 'P3>P1');
  assert.equal(result.holds[0].evidence.unit_cost, 4000);
  assert.equal(result.notices.filter(r => r.level === 'critical').length, 1);
  assert.equal(policy.gateFor(db, 'PK')('up0', 'P2'), 'cost_hold');
  assert.equal(policy.gateFor(db, 'PK')('base0', 'P1'), null);
  assert.equal(rank.rankings(db, 'PK', 'growth', [])[0].version, 1);
  assert.throws(() => policy.resume(db, 'PK', 'growth', result.holds[0].id, ''), /restart/);
  policy.resume(db, 'PK', 'growth', result.holds[0].id, 'audit');
  await policy.cycle(db, 'PK');
  assert.equal(policy.report(db, 'PK', 'growth').holds.length, 0);
});

test('auto-release on a passing holdout, stable control assignment, rollback and no immediate replay', async t => {
  const db = setup(t);
  for (let i = 0; i < 20; i++) {
    const signed = new Date(Date.UTC(2021, i, 1)).toISOString();
    const settled = new Date(Date.UTC(2021, i, 29)).toISOString();
    place(db, 'train' + i, 1000, i % 2 ? 20 : 1, { features: i % 2 ? [46, 60, 90] : [68, 40, 90] }, { signed, settled });
  }
  await policy.cycle(db, 'PK');
  const active = () => rank.rankings(db, 'PK', 'growth', db.raw.prepare('SELECT * FROM placements').all())[0];
  const w = active();
  assert.equal(w.version, 1);
  assert.equal(w.control.version, 0);
  const assignments = [0, 0];
  for (let i = 0; Math.min(...assignments) < 5 && i < 500; i++) {
    const id = 'v' + i;
    const a = rank.assignment(w, id);
    assert.deepEqual(a, rank.assignment(w, id));
    const control = a.arm === 'control';
    if (assignments[+control] >= 5) continue;
    assignments[+control]++;
    place(db, id, control ? 12000 : 40000, 10, { origin: 'P3', rank_experiment: a.experiment, rank_arm: a.arm, version: a.version });
  }
  await policy.cycle(db, 'PK');
  assert.equal(active().version, 0);
  assert.equal(active().proposal, undefined);
  assert.ok(active().shadow);
  assert.notDeepEqual(active().shadow, w.weights);
  assert.ok((await rank.keywordFeedback(db, 'PK')).exploring.includes('P3>P1'));
  await policy.cycle(db, 'PK');
  assert.equal(active().version, 0);
});

test('agent prompt goes live only after mature validation beats cost and lift in all affected markets', async t => {
  const db = setup(t);
  const candidate = sp.v4Proposal();
  const p = await sp.createProposal(db, candidate, { author: 'agent' });
  const llm = require('./helpers').fakeLlm(args => JSON.stringify({
    score: args.messages[0].content.includes('high-user') === (args.system === candidate.system_prompt) ? 85 : 35,
    risks: [], reasons: ['fit'],
  }));
  for (const market of ['PK', 'BD', 'IN']) {
    for (let i = 0; i < 20; i++) {
      const id = market + i;
      const name = i % 2 ? 'high-user' : 'low-user';
      db.raw.prepare(`INSERT INTO channels(id,url,name,country,created_at,updated_at)
        VALUES(?,?,?,?,'2020-01-03','2020-01-04')`).run(id, id, name, market);
      db.raw.prepare(`INSERT INTO deals(id,market,channel_id,name,import_id,deal_date,users,paid_pkr,created_at)
        VALUES(?,?,?,?,'batch','2020-02-01',?,4100,'2020-02-01')`).run(id, market, id, name, i % 2 ? 20 : 1);
      db.raw.prepare("INSERT INTO deal_weeks(id,deal_id,seq,amount_pkr,users_cumulative) VALUES(?,?,1,4100,?)").run(id, id, i % 2 ? 20 : 1);
    }
  }
  const run = () => sp.runBacktest({ db, llm }, p.id, { splitAt: '2020-01-20', maxUsd: 2 });
  const before = await run();
  assert.equal(before.status, 'backtested');
  assert.equal(before.backtest.validation.PK.after, 20);
  for (const m of ['BD','IN']) policy.configure(db, m, 'growth', { monthly_cap: 100000, unit_limit: 2000, min_creators: 5 });
  const active = await run();
  assert.equal(active.status, 'active');
  assert.equal(active.decided_by, 'policy');
  assert.equal((await sp.getState(db)).experiment.control, p.base_version);
});

test('global scoring rollback requires the active experiment and a matching healthy control', async t => {
  const db = setup(t);
  const p = await sp.createProposal(db, sp.v4Proposal());
  await sp.transition(db, p.id, 'backtested', { actor: 'system', patch: { backtest: { population: { scored_inputs: 10 }, errors: {} } } });
  const live = await sp.approve(db, p.id, { actor: 'human' });
  for (let i = 0; i < 10; i++) {
    place(db, 'p' + i, i < 5 ? 12000 : 40000, 10, { origin: 'P3', prompt_experiment: live.experiment_id,
      prompt_arm: i < 5 ? 'control' : 'treatment' }, { tier: i < 5 ? 'P3' : 'P1' });
  }
  await policy.cycle(db, 'PK');
  assert.equal((await sp.getState(db)).version, p.base_version);
  assert.equal((await sp.getProposal(db, p.id)).status, 'rolled_back');
});

test('reach uses CPM, zero outcomes count as loss, and budget is enforced separately', async t => {
  const db = setup(t, 'reach');
  for (let i = 0; i < 5; i++) place(db, 'view' + i, 2100, 0, {}, { goal: 'reach', views: 1000 });
  await policy.cycle(db, 'PK');
  assert.equal(policy.report(db, 'PK', 'reach').holds[0].evidence.unit_cost, 2100);
  assert.equal(policy.report(db, 'PK', 'growth').holds.length, 0);
  const result = policy.summarize([{ channel_id: 'x', users: 0, cost: 20 }], { min_creators: 1, goal: 'growth', unit_limit: 2000 });
  assert.equal(result.over, true);
  assert.equal(result.unit_cost, null);
});

test('paid overrun pauses new commitments even with inexpensive conversions, preserving the signed order', async t => {
  const db = setup(t);
  const goal = 'growth';
  const limits = monthly_cap => policy.configure(db, 'PK', goal, { monthly_cap, unit_limit: 2000, min_creators: 5 });
  limits(10000);
  place(db, 'paid', 12000, 100, {}, { signed: nowIso(), settled: null });
  await db.exec("UPDATE placements SET accrued=12000, cost=NULL, users=NULL WHERE id='paid'");
  await policy.cycle(db, 'PK');
  const report = policy.report(db, 'PK', goal);
  assert.equal(report.rule.spent, 12000);
  assert.equal(report.rule.remaining, 0);
  assert.equal(report.holds[0].scope, 'budget');
  assert.throws(() => policy.resume(db, 'PK', goal, report.holds[0].id, 'restart'), /budget/);
  assert.throws(() => policy.reserve(db, 'PK', goal, 1), /monthly/);
  assert.equal(policy.gateFor(db, 'IN')('other', 'P1'), null);
  assert.equal((await db.queryOne("SELECT settled_at FROM placements WHERE id='paid'")).settled_at, null);
  limits(20000);
  await policy.cycle(db, 'PK');
  assert.equal(policy.gateFor(db, 'PK')('other', 'P1'), 'cost_hold');
  policy.resume(db, 'PK', goal, report.holds[0].id, 'reviewed');
  assert.equal(policy.gateFor(db, 'PK')('other', 'P1'), null);
  assert.equal(policy.report(db, 'PK', goal).rule.remaining, 8000);
});

test('personal notifications use a private destination, persist, prioritize urgent events, and retry without leaking secrets', async t => {
  const db = setup(t);
  const config = { lark: { enabled: true, appId: 'fake', appSecret: 'private', openId: 'ou_test' } };
  notices.notify(db, 'PK', 'critical', 'test', 'unique');
  notices.notify(db, 'PK', 'critical', 'test', 'unique');
  const calls = [];
  const deps = { db, config, larkRequest: async (url, params) => {
    const body = JSON.parse(params.body);
    calls.push({ url, body });
    if (calls.length === 2) throw Error('private');
    return { ok: true, json: async () => ({ code: 0, tenant_access_token: 'test' }) };
  } };
  await notices.flush({ ...deps, config: { ...config, demo: true } });
  assert.equal(calls.length, 0);
  await notices.flush(deps);
  assert.equal(calls[1].body.receive_id, 'ou_test');
  assert.ok(calls[1].url.endsWith('receive_id_type=open_id'));
  assert.match(calls[1].body.content, /紧急/);
  assert.doesNotMatch(JSON.stringify(policy.report(db, 'PK', 'growth')), /private/);
  db.raw.exec('UPDATE policy_notices SET retry_at=NULL');
  await notices.flush(deps);
  assert.equal(calls[3].body.uuid, calls[1].body.uuid);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM policy_notices WHERE sent_at IS NOT NULL').get().n, 2);
});
