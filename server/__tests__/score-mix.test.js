const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const rank = require('../ranking');
const { learn, fit, INITIAL } = require('../score-mix');
const { rankLive } = require('../priority');
const policy = require('../cost-policy');

function sample(n = 20) {
  return Array.from({ length: n }, (_, i) => {
    const ruleWins = i % 2 === 1;
    const signed = Date.UTC(2019, i, 1);
    const end = new Date(signed + 28 * 86400000).toISOString();
    return { id: 'p' + i, channel_id: 'c' + i, market: 'PK', tier: 'P3', goal: 'growth',
      signed_at: new Date(signed).toISOString(), due_at: end, settled_at: end, quote: 10000,
      snapshot: JSON.stringify({ weeks: 4, rule_score: ruleWins ? 85 : 45, llm_score: ruleWins ? 15 : 42 }),
      cost: 10000, contribution: ruleWins ? 28000 : 22000, users: ruleWins ? 8 : 5 };
  });
}
const train = (rows, active = INITIAL) => learn(rows, active, null, [], 4);
function insert(db, rows) {
  const add = db.raw.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,signed_at,due_at,settled_at,snapshot,quote,cost,contribution,users)
    VALUES(@id,@channel_id,@market,@tier,@goal,@signed_at,@due_at,@settled_at,@snapshot,@quote,@cost,@contribution,@users)`);
  for (const p of rows) {
    db.raw.prepare('INSERT INTO channels(id,url,name,country,created_at) VALUES(?,?,?,?,?)')
      .run(p.channel_id, p.channel_id, 'Test', p.market, p.signed_at);
    add.run(p);
  }
}

test('missing scores, unknown outcomes, other windows, late settlements and repeat deals cannot supply a validation cohort', () => {
  const rows = sample();
  for (const change of [
    { snapshot: '{}' }, { snapshot: JSON.stringify({ rule_score: null, llm_score: 42, weeks: 4 }) },
    { users: null }, { channel_id: 'c1' }, { settled_at: null }, { due_at: rows[0].signed_at },
  ]) {
    assert.equal(train([{ ...rows[0], ...change }, ...rows.slice(1)]).n, 19);
  }
  rows[0].settled_at = rows[12].signed_at;
  const late = train(rows);
  assert.equal(late.train, 11);
  assert.equal(late.proposal, undefined);
});

test('historical rules can gain weight, and the next cohort can favor the model again', () => {
  const rows = sample();
  const result = train(rows);
  assert.deepEqual(result.before, { per100: 5, roi: 1.2 });
  assert.deepEqual(result.after, { per100: 8, roi: 1.8 });
  assert.ok(result.proposal.rule > 50);
  assert.ok(fit(15, 85, result.proposal) > fit(42, 45, result.proposal));
  assert.ok(fit(42, 100, result.proposal) <= 44, 'high rules cannot bypass P3');
  assert.equal(fit(null, 85, result.proposal), null);
  assert.equal(fit(42, null, result.proposal), 42);
  const next = rows.map(p => ({ ...p, users: 13 - p.users, contribution: null }));
  const reversed = train(next, result.proposal);
  assert.ok(reversed.proposal.rule < result.proposal.rule);
  assert.equal(reversed.after.roi, null);
});

test('validation cannot pick weights and only reach retains its ROI check', () => {
  const rows = sample();
  const baseline = train(rows);
  const reversed = train(rows.map((p, i) => i < 12 ? p : { ...p, users: 13 - p.users }));
  assert.equal(reversed.candidate, baseline.candidate);
  assert.equal(reversed.proposal, undefined);
  const lowerROI = rows.map(p => ({ ...p, contribution: 50000 - p.contribution }));
  assert.deepEqual(train(lowerROI).proposal, baseline.proposal);
  const exposure = train(lowerROI.map(p => ({ ...p, goal: 'reach', views: p.users * 1000 })));
  assert.equal(exposure.roi_blocked, true);
  assert.equal(exposure.proposal, undefined);
  const reach = train(rows.map(p => ({ ...p, goal: 'reach', views: 13000 - p.users * 1000 })));
  assert.equal(reach.proposal, undefined);
  assert.equal(reach.before.per100, 8000);
});

test('the validation gain must exceed 5% and zero activations still count towards costs', () => {
  const rows = sample().map((p, i) => ({ ...p, users: i % 2 ? 21 : 20 }));
  const edge = train(rows);
  assert.equal(edge.before.per100, 20);
  assert.equal(edge.after.per100, 21);
  assert.equal(edge.proposal, undefined);
  rows[12].users = 0;
  rows[12].contribution = null;
  const partial = train(rows);
  assert.equal(partial.n, 20);
  assert.equal(partial.before.per100, 15);
  assert.equal(partial.before.roi, null);
  assert.equal(partial.after.roi, null);
  assert.ok(partial.proposal.rule > 0);
  const negative = train(rows.map((p, i) => ({ ...p, contribution: i % 2 ? 9000 : 0 })));
  assert.ok(negative.after.roi < 0);
  assert.deepEqual(negative.proposal, partial.proposal, 'ROI is advisory for growth');
});

test('growth selects 3,000 activations over 2,000 at equal spend despite a drop in ROI', async t => {
  const db = openDb();
  t.after(() => db.close());
  const prior = train(sample()).proposal;
  db.raw.prepare(`INSERT INTO ranking_versions(market,goal,tier,weights,evidence,at)
    VALUES('PK','growth','P3','[50,30,20]',?,'2018-12-01')`).run(JSON.stringify({ next_mix: prior }));
  // Each ranking selects four of eight validation creators at ¥9,000 per creator.
  insert(db, sample().map((p, i) => ({ ...p, quote: 900000, cost: 900000,
    users: i % 2 ? 500 : 750, contribution: i % 2 ? 2520000 : 1980000 })));
  const current = () => rank.current(db, 'PK', 'growth', 'P3');
  const limits = { monthly_cap: 3600000, min_creators: 5 };
  policy.configure(db, 'PK', 'growth', { ...limits, unit_limit: 1100 });
  await policy.cycle(db, 'PK');
  assert.equal(current().version, 1, 'the better candidate still exceeds an ¥11 CPA cap');
  policy.configure(db, 'PK', 'growth', { ...limits, unit_limit: 2000 });
  await policy.cycle(db, 'PK');
  const w = current();
  assert.equal(w.version, 2);
  assert.ok(w.mix.rule < prior.rule);
  assert.deepEqual(w.lastMix.before, { per100: 2000 / 360, roi: 1.8 });
  assert.deepEqual(w.lastMix.after, { per100: 3000 / 360, roi: 1.2 });
});

test('automatic deployment stays within the market, tier, goal, budget and control assignment, then rolls back', async t => {
  const db = openDb();
  t.after(() => db.close());
  const rows = sample();
  insert(db, rows);
  const active = () => rank.current(db, 'PK', 'growth', 'P3');
  await policy.cycle(db, 'PK');
  assert.equal(active().version, 0);
  policy.configure(db, 'PK', 'growth', { unit_limit: 1000, monthly_cap: 1000000, min_creators: 5 });
  await policy.cycle(db, 'PK');
  assert.equal(active().version, 0, '12.5 CNY is above the 10 CNY limit');
  policy.configure(db, 'PK', 'growth', { unit_limit: 2000, monthly_cap: 1000000, min_creators: 5 });
  await policy.cycle(db, 'PK');
  const w = active();
  assert.equal(w.version, 1);
  assert.equal(w.lastMix.test, 8);
  assert.ok(w.mix.rule > 50);
  assert.deepEqual(w.weights, [50, 30, 20]);
  assert.equal(w.control.mix.rule, 0);
  for (const group of [['IN','growth','P3'], ['PK','reach','P3'], ['PK','growth','P1']]) {
    assert.equal(rank.current(db, ...group).mix.rule, 0);
  }
  const candidates = Array.from({ length: 60 }, (_, i) => ({ id: 'live' + i, country: 'PK', llm_status: 'done',
    llm_score: i % 2 ? 15 : 42, relevance_score: i % 2 ? 85 : 45 }));
  const ranked = await rankLive(db, candidates);
  const treated = ranked.filter(c => c.rule_weight);
  const controls = ranked.filter(c => !c.rule_weight);
  assert.equal(treated[0].relevance_score, 85);
  assert.equal(controls[0].llm_score, 42);
  assert.ok(ranked.every(c => c.priority === 'P3'));
  rank.changeWeights(db, 'PK', 'growth', { action: 'rollback', tier: 'P3', version: 1 }, rows);
  await policy.cycle(db, 'PK');
  assert.equal(active().mix.rule, 0);
  assert.equal(active().version, 0);
  assert.equal((await rankLive(db, candidates))[0].llm_score, 42);
});
