const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const reserve = require('../creator-reserve');
const { sampleQuality } = require('../video-quality');
const { eligibility } = require('../eligibility');
const batches = require('../trial-batches');

const clean = Array.from({length: 5}, (_, i) => ({ id: 'v' + i, views: 1000, likes: 40, comments: 7 }));
const bad = [...clean.slice(0,4), {...clean[4], id: 'spike', views: 20000}];

function setup(t) {
  const db = openDb();
  t.after(() => db.close());
  const raw = db.raw;
  raw.prepare("INSERT INTO channels(name,id,country,url,created_at) VALUES('Creator','c','PK','url','2025')").run();
  raw.prepare("INSERT INTO scores(channel_id,status,score) VALUES('c','done',97)").run();
  const read = () => raw.prepare('SELECT * FROM creator_reserves').get();
  const gate = () => eligibility(db, ['c']).get('c');
  return {db, raw, read, gate};
}

test('backfill uses saved samples, preserves manual rejection and does not reopen scheduled mail', t => {
  const { raw, read, gate } = setup(t);
  raw.prepare("INSERT INTO creator_evidence(channel_id,state,videos,checked_at) VALUES('c','ready',?,'2025')")
    .run(JSON.stringify({sample:bad}));
  raw.prepare("INSERT INTO creator_reviews VALUES('c','reject','old','permanent','2025')").run();
  reserve.backfill(raw);
  assert.equal(read(), undefined);
  assert.equal(gate().block, 'rejected');
  raw.prepare("DELETE FROM creator_reviews WHERE channel_id='c'").run();
  raw.prepare("INSERT INTO emails(to_email,id,channel_id,status,created_at,scheduled_at) VALUES('a@example.test','e','c','scheduled','2025','2030')").run();
  reserve.backfill(raw);
  assert.equal(read().phase, 'held');
  assert.equal(raw.prepare("SELECT status FROM emails WHERE id='e'").get().status, 'draft');
  assert.equal(gate().block, 'reserve');
});

test('fresh, distinct, complete uploads must replace the flagged video before a P3 trial', t => {
  const {raw, read, gate, db} = setup(t);
  const at = n => new Date(Date.now() - (30 - n) * 60000).toISOString();
  const observe = (n, videos, state = 'ok') => reserve.observe(raw, 'c', state, videos, at(n));
  observe(1, bad);
  const since = read().held_at;
  observe(2, clean);
  assert.equal(read().phase, 'held');
  observe(3, [...bad.slice(0,4), {...bad[4], views:25000}]);
  assert.equal(read().held_at, since);
  raw.prepare("UPDATE creator_reserves SET phase='checking', requested_at=?").run(at(4));
  observe(5, bad);
  assert.equal(read().phase, 'checking');
  observe(6, [...clean.slice(0,4), {...clean[4], id:'spike'}]);
  assert.equal(read().phase, 'checking');
  observe(7, [...clean.slice(0,4), {...clean[4], comments:null}]);
  assert.equal(read().phase, 'checking');
  observe(8, [...clean.slice(0,4), clean[0]]);
  assert.equal(read().phase, 'checking');
  observe(9, clean.slice(0,4), 'partial');
  assert.equal(read().phase, 'checking');
  observe(10, clean);
  assert.equal(read().phase, 'trial');
  batches.openBatch(db, 'PK', 'growth', {cap:10000, limit_cost:1000});
  assert.equal(gate().block, null);
  raw.prepare("UPDATE scores SET risks='gambling'").run();
  assert.ok(gate().block);
  raw.prepare("UPDATE scores SET risks=NULL").run();
  observe(11, [], 'failed');
  assert.equal(gate().block, 'reserve');
  observe(12, clean);
  assert.equal(gate().block, null);
  observe(13, bad);
  assert.equal(read().phase, 'held');
  assert.equal(gate().block, 'reserve');
});

test('pilot balance counts prior quotes and higher actual or accrued fees only within this batch', t => {
  const {db, raw} = setup(t);
  batches.openBatch(db, 'PK', 'growth', {cap:10009, limit_cost:1000});
  const batch = batches.latest(db, 'PK');
  const add = raw.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,batch_id,quote,snapshot,signed_at,
    due_at,settled_at,cost,accrued) VALUES(?,'c','PK','P3','growth',?,?,'{}','2024','2025',?,?,?)`);
  add.run('a', batch.id, 400, '2025', 200, null);
  add.run('b', batch.id, 150, '2025', 250, null);
  add.run('c', batch.id, 100, null, null, 200);
  assert.equal(reserve.trialBalance(db, batch, 'c'), 150);
  assert.equal(reserve.trialBalance(db, {...batch, remaining:45}, 'c'), 45);
  assert.equal(reserve.trialBalance(db, {...batch, status:'paused'}, 'c'), 0);
  assert.equal(reserve.trialBalance(db, {...batch, id:'other'}, 'c'), 1000);
});
