const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('./helpers');
const { candidates, existing, patterns } = require('../creator-advancement');
const { keywordFeedback } = require('../ranking');
const { rankLive } = require('../priority');
const { eligibility } = require('../eligibility');
const policy = require('../cost-policy');
const { TOPICS } = require('../adjacent');

const rule = { market: 'PK', goal: 'growth', min_creators: 5, unit_limit: 1000, monthly_cap: 10000000 };

function row(channel, i, users = 10) {
  const start = Date.UTC(2021, i, 1);
  const end = new Date(start + 28 * 86400000).toISOString();
  return { id: channel + '-' + i, channel_id: channel, market: 'PK', goal: 'growth', tier: 'P3',
    signed_at: new Date(start).toISOString(), due_at: end, settled_at: end, cost: 10000, users };
}

test('three consecutive mature results must each beat the peer median and meet both cost limits', () => {
  const peers = Array.from({ length: 5 }, (_, i) => row('peer' + i, 0));
  const wins = [1, 2, 3].map(i => row('a', i, 15));
  const eligible = rows => candidates([...peers, ...rows], rule).has('a');
  assert.ok(eligible(wins));
  assert.ok(!eligible(wins.slice(1)));
  for (const change of [{ users: 10 }, { users: 0 }, { users: null }, { goal: 'reach' }, { tier: 'P1' },
    { market: 'BD' }, { settled_at: null }, { settled_at: wins[1].signed_at }, { settled_at: '2099-01-01' }]) {
    assert.ok(!eligible([wins[0], { ...wins[1], ...change }, wins[2]]));
  }
  assert.ok(!eligible([...wins, row('a', 4, 10)]));
  const all = [...peers, ...wins.map(p => ({ ...p, batch_id: 'b' }))];
  assert.ok(!candidates(all, rule, new Map([['b', 666]])).has('a'));
  assert.ok(!candidates(all, { ...rule, unit_limit: 666 }).has('a'));
  assert.ok(candidates(all, { ...rule, unit_limit: 667 }).has('a'));
  const reach = all.map(r => ({ ...r, goal: 'reach', views: r.users * 1000, users: 0 }));
  assert.ok(candidates(reach, { ...rule, goal: 'reach' }).has('a'));
  assert.ok(!candidates(reach, { ...rule, goal: 'reach', unit_limit: 666 }).has('a'));
});

test('benchmarks are as of settlement and count each other creator once', () => {
  const wins = [1, 2, 3].map(i => row('a', i, 15));
  const peers = [1, 2, 3, 4].map(i => row('peer' + i, 0));
  assert.equal(candidates([...peers, ...wins, row('late', 2)], rule).size, 0);
  const more = [0, 1, 2, 3].map(i => row('one', i, 100));
  const result = candidates([...peers, ...wins, ...more], rule).get('a');
  assert.deepEqual(result.checks.map(x => [x.median, x.peers]), [[10,5],[10,5],[10,5]]);
});

test('new P1 commitments retain P3 lineage and controls, traits use only first signing evidence', async t => {
  const app = await startTestApp();
  t.after(() => app.close());
  const db = app.deps.db;
  const sql = db.raw;
  const add = sql.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,signed_at,due_at,settled_at,cost,quote,snapshot,users)
    VALUES(@id,@channel_id,@market,@tier,@goal,@signed_at,@due_at,@settled_at,@cost,@cost,@snapshot,@users)`);
  for (let i = 0; i < 10; i++) {
    const id = 'tester' + i;
    sql.prepare("INSERT INTO channels(id,url,name,country,created_at) VALUES(?,?,?,'PK','2020-01-01')").run(id, id, id);
    sql.prepare("INSERT INTO scores(channel_id,status,score) VALUES(?,'done',32)").run(id);
    for (let j = 0; j < 3; j++) {
      const winner = i < 5;
      const videos = { sample: Array(5).fill({}), views: (j ? !winner : winner) ? 5000 : 300,
        likes: winner ? null : 0.04, comments: 0.002, confidence: 75, alerts: [] };
      add.run({ ...row(id, j, winner ? 15 : 10), snapshot: JSON.stringify({ videos, keyword: winner ? TOPICS[0].PK : 'other' }) });
    }
  }
  const id = 'tester0';
  const gate = eligibility(db, [id]).get(id);
  sql.prepare("INSERT INTO creator_reviews(channel_id,decision,fingerprint,note,at) VALUES(?,'approve',?,'checked','2020')").run(id, gate.fingerprint);
  const current = () => existing(db, 'PK', 'growth');
  await policy.cycle(db, 'PK');
  assert.equal(current().size, 0, 'no cost ceiling');
  policy.configure(db, 'PK', 'growth', rule);
  await policy.cycle(db, 'PK');
  assert.equal(current().size, 5);
  const earned = current().get(id);
  assert.equal(earned.checks.length, 3);
  await policy.cycle(db, 'PK');
  assert.deepEqual(current().get(id), earned);
  assert.equal(existing(db, 'PK', 'reach').size, 0);
  assert.equal(existing(db, 'IN', 'growth').size, 0);
  const stats = patterns(db, 'PK', 'growth', 4);
  assert.deepEqual(stats.traits.map(x => x.metric), ['views', 'keyword']);
  assert.equal(stats.traits[0].promoted_median, 5000);
  assert.equal(stats.traits[0].peer_median, 300);
  assert.equal(stats.traits[1].keyword, TOPICS[0].PK.toLowerCase());
  assert.equal(stats.traits[1].peer_matches, 0);
  assert.deepEqual(patterns(db, 'PK', 'growth', 3).traits, []);
  assert.deepEqual((await keywordFeedback(db, 'PK')).p3_traits, stats.traits);
  const ranked = await rankLive(db, [{ id: 'other', country: 'PK', llm_status: 'done', llm_score: 65 },
    { id, country: 'PK', llm_status: 'done', llm_score: 32 }]);
  assert.equal(ranked[0].priority, 'P1');
  assert.equal(ranked[0].llm_score, 32);
  assert.equal(ranked[0].id, id);
  const dashboard = async () => (await app.call('GET', '/decisions/PK')).body;
  const data = await dashboard();
  const c = data.creators.find(x => x.id === id);
  assert.equal(c.tier, 'P1');
  assert.equal(c.block, null);
  assert.equal(data.p3_learning.promoted, 5);
  assert.ok(data.placements.every(p => p.tier === 'P3'));
  sql.prepare("INSERT INTO cost_holds(market,goal,scope,evidence,signature,at) VALUES('PK','growth','P3>P1','{}','test','2022')").run();
  assert.equal(eligibility(db, [id]).get(id).block, 'cost_hold');
  sql.prepare("UPDATE cost_holds SET resumed_at='2023'").run();
  const body = { action: 'commit', goal: 'growth', id, quote: 12000, version: c.version, confirmed: true, fingerprint: c.fingerprint };
  assert.equal((await app.call('POST', '/decisions/PK', body)).body.code, 'STALE');
  const res = await app.call('POST', '/decisions/PK', { ...body, advanced_at: earned.at });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const next = sql.prepare('SELECT * FROM placements WHERE settled_at IS NULL').get();
  assert.equal(next.tier, 'P1');
  assert.equal(next.batch_id, null);
  assert.equal(JSON.parse(next.snapshot).origin, 'P3');
  assert.equal(JSON.parse(next.snapshot).advancement, earned.at);
  assert.equal(sql.prepare('SELECT score FROM scores WHERE channel_id=?').get(id).score, 32);
  sql.prepare("UPDATE creator_reviews SET decision='reject' WHERE channel_id=?").run(id);
  assert.equal(eligibility(db, [id]).get(id).block, 'rejected');
  sql.prepare("DELETE FROM creator_advancements WHERE channel_id='tester4'").run();
  assert.deepEqual(patterns(db, 'PK', 'growth', 4).traits, []);
});
