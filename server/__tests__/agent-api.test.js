const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, fakeYouTube, fakeLlm, promptKind, testConfig } = require('./helpers');
const { openDb } = require('../db');
const { createQuota } = require('../youtube-quota');
const agent = require('../agent');

const mk = (i, extra = {}) => ({
  id: `UC${i}`, title: `PK Creator ${i}`, description: `online earning app jazzcash. mail c${i}@creators.test`, country: 'PK',
  uploads: [{ title: `Earning video ${i}` }], ...extra,
});
const CHANNELS = [
  ...Array.from({ length: 7 }, (_, i) => mk(i)),
  mk(7, { description: 'earning tips, no contact here' }),
  mk(8, { country: 'AE' }),
];

const BODY = 'Hi {name}, your recent video on earning apps explained the withdrawal steps really clearly, and your comments show viewers actually trying it themselves. EARN111 is an offerwall app where users complete small tasks and earn real money on their phones every day. We would love one dedicated video about EARN111 with our download link in the description. If you are interested, message us on WhatsApp or Telegram, or simply reply to this email and we will share the details with you.';

let t;
before(async () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db });
  const llm = fakeLlm((args) => {
    if (promptKind(args) === 'review') return JSON.stringify({ score: 72, reasons: ['r'], risks: [], audience_language: 'urdu', pitch_angle: 'p' });
    if (promptKind(args) === 'draft') {
      const name = /channel_name: (.*)/.exec(args.messages[0].content)[1];
      return JSON.stringify({ subject: `Collab with ${name}`, body: BODY.replace('{name}', name), whatsapp: 'hi' });
    }
    return '{}';
  });
  const config = testConfig({ smtp: { host: 'smtp.gmail.com', port: 465, user: 'pk@example.com', pass: 'abcdabcdabcdabcd' } });
  t = await startTestApp({ config, overrides: { db, quota, youtube: fakeYouTube(CHANNELS, { quota }), llm } });
  await t.call('PUT', '/outreach/settings', { sender_by_market: { PK: 'env' } });
});
after(async () => { await t.close(); });

test('settings: defaults, cleaning, market switch brings that market\'s keywords', async () => {
  const ov = await t.call('GET', '/agent/overview');
  assert.equal(ov.body.settings.market, 'PK');
  assert.equal(ov.body.settings.max_new, 30);
  assert.deepEqual(ov.body.ready, { youtube: true, llm: true, sender: true });
  const s = await t.call('PUT', '/agent/settings', { market: 'IN' });
  assert.equal(s.body.market, 'IN');
  assert.ok(s.body.keywords.some(k => /[ऀ-ॿ]/.test(k)));
  const back = await t.call('PUT', '/agent/settings', { market: 'PK', keywords: ['earning'], max_new: 5 });
  assert.deepEqual(back.body.keywords, ['earning']);
  assert.equal(back.body.max_new, 5);
});

test('a run goes through all five steps and logs each one', async () => {
  const r = await t.call('POST', '/agent/runs', {});
  assert.equal(r.status, 200);
  await t.deps.tasks.idle();
  const run = (await t.call('GET', `/agent/runs/${r.body.id}`)).body;
  assert.equal(run.status, 'done', JSON.stringify(run.steps));
  const step = (k) => run.steps.find(s => s.key === k);
  assert.equal(step('search').count, 5, 'max_new = 5');
  const d = step('search').detail;
  assert.equal(d.new, 8, 'every new channel in the market is stored');
  assert.deepEqual([d.processed, d.from_queue, d.queued, d.queue_left], [5, 0, 3, 3], '5 worked on, the rest wait in the queue');
  const queued = (await t.deps.db.query('SELECT found_run_id, found_keyword, arm, queued_at, processed_run_id FROM channels WHERE queued_at IS NOT NULL')).rows;
  assert.equal(queued.length, 3);
  for (const q of queued) {
    assert.equal(q.found_run_id, r.body.id, 'the queue keeps the run that found it');
    assert.ok(q.found_keyword && q.arm === 'fixed', 'and its keyword and arm');
    assert.equal(q.processed_run_id, null);
  }
  assert.ok(step('search').detail.quota_used > 0);
  assert.equal(step('contacts').detail.with_email, 5);
  assert.equal(step('score').detail.P1, 5);
  assert.ok(step('score').detail.cost_usd > 0);
  assert.equal(step('draft').count, 5);
  assert.equal(step('send').status, 'waiting');
  assert.equal(step('send').detail.reason, 'needs_confirmation', 'first batch waits for a person');
  for (const s of run.steps) assert.ok(s.started_at && s.finished_at, `${s.key} timed`);
});

test('the next run takes the queue first: channels left over are not found as new again', async () => {
  await t.call('PUT', '/outreach/settings', { auto_send_by_market: { PK: true } });
  const r = await t.call('POST', '/agent/runs', {});
  await t.deps.tasks.idle();
  const run = (await t.call('GET', `/agent/runs/${r.body.id}`)).body;
  const step = (k) => run.steps.find(s => s.key === k);
  assert.equal(step('search').detail.duplicates, 8, 'all 8 were stored by the first run');
  assert.equal(step('search').detail.new, 0);
  assert.equal(step('search').detail.from_queue, 3);
  assert.equal(step('search').detail.queue_left, 0);
  assert.equal(step('search').count, 3);
  const taken = (await t.deps.db.query('SELECT processed_run_id, found_run_id FROM channels WHERE processed_run_id = ?', [r.body.id])).rows;
  assert.equal(taken.length, 3);
  assert.ok(taken.every(c => c.found_run_id !== r.body.id), 'found by the first run, worked on by this one');
  assert.equal(step('contacts').detail.with_email, 2, 'one has no contact');
  assert.equal(step('send').detail.queued, 2, 'auto-send queued them');
  assert.equal(step('send').status, 'done');

  const third = await t.call('POST', '/agent/runs', {});
  await t.deps.tasks.idle();
  const run3 = (await t.call('GET', `/agent/runs/${third.body.id}`)).body;
  assert.equal(run3.status, 'done');
  assert.equal(run3.steps[0].key, 'plan');
  assert.equal(run3.steps[0].status, 'skipped', 'the keyword agent is off by default');
  assert.equal(run3.steps[1].count, 0);
  assert.deepEqual(run3.steps.slice(2).map(s => s.status), ['skipped', 'skipped', 'skipped', 'skipped']);
});

test('stop: a stop request ends the run before the next step', async () => {
  const db = t.deps.db;
  const id = 'run-stop';
  await db.exec("INSERT INTO agent_runs (id, status, created_at) VALUES (?, 'running', ?)", [id, new Date().toISOString()]);
  assert.equal((await t.call('POST', '/agent/runs', {})).body.code, 'AGENT_RUNNING', 'one run at a time');
  assert.equal((await t.call('POST', `/agent/runs/${id}/stop`, {})).status, 200);
  assert.equal((await t.call('POST', '/agent/runs/nope/stop', {})).status, 404);
  await agent.markInterrupted(db);
  assert.equal((await db.queryOne('SELECT status FROM agent_runs WHERE id = ?', [id])).status, 'error');
});

test('schedule: each market once a day after the hour, in order, never twice', async () => {
  await t.call('PUT', '/agent/settings', { schedule_enabled: true, schedule_hour_utc: 4 });
  assert.equal(await agent.scheduleTick(t.deps, new Date('2026-12-03T03:00:00Z')), null, 'before the hour');
  const markets = [];
  for (let i = 0; i < 3; i++) {
    const run = await agent.scheduleTick(t.deps, new Date('2026-12-03T05:00:00Z'));
    assert.ok(run?.id);
    await run.done;
    await t.deps.db.exec("UPDATE agent_runs SET created_at = '2026-12-03T05:00:00Z' WHERE id = ?", [run.id]);
    markets.push((await t.deps.db.queryOne('SELECT market FROM agent_runs WHERE id = ?', [run.id])).market);
  }
  assert.deepEqual(markets, ['PK', 'IN', 'BD']);
  assert.equal(await agent.scheduleTick(t.deps, new Date('2026-12-03T09:00:00Z')), null, 'already ran today');
  const ov = await t.call('GET', '/agent/overview');
  assert.ok(ov.body.runs.some(x => x.trigger === 'scheduled'));
  assert.equal(ov.body.today.senders[0].key, 'env');
});

test('sending paused for the market: the draft step is skipped and writes nothing (no model spend)', async () => {
  await t.call('PUT', '/outreach/settings', { send_markets: ['IN'] });
  try {
    const db = t.deps.db;
    const before = (await db.queryOne("SELECT COUNT(*) AS n FROM llm_ledger WHERE purpose = 'draft'")).n;
    const ids = (await db.query("SELECT id FROM channels WHERE country = 'PK' LIMIT 3")).rows.map(r => r.id);
    assert.ok(ids.length);
    const steps = agent.agentSteps(t.deps, { ...(await agent.getAgentSettings(db)), market: 'PK' }, 'test-run');
    const r = await steps.draft({ channelIds: ids });
    assert.deepEqual([r.status, r.count, r.detail.reason], ['skipped', 0, 'market_paused']);
    assert.equal((await db.queryOne("SELECT COUNT(*) AS n FROM llm_ledger WHERE purpose = 'draft'")).n, before);
  } finally {
    await t.call('PUT', '/outreach/settings', { send_markets: ['PK', 'IN', 'BD'] });
  }
});

test('schedule: a manual run that finished today counts as the day\'s run; a failed one does not', async () => {
  const db = t.deps.db;
  await t.call('PUT', '/agent/settings', { schedule_enabled: true, schedule_hour_utc: 4 });
  const day = '2026-12-20';
  const ins = (id, market, status) => db.exec(
    "INSERT INTO agent_runs (id, status, trigger_type, market, keywords, max_new, steps, created_at) VALUES (?, ?, 'manual', ?, '[]', 5, '[]', ?)",
    [id, status, market, `${day}T02:00:00Z`]);
  await ins('m-pk', 'PK', 'done');
  await ins('m-in', 'IN', 'llm_unavailable');
  const run = await agent.scheduleTick(t.deps, new Date(`${day}T05:00:00Z`));
  assert.ok(run?.id);
  await run.done;
  assert.equal((await db.queryOne('SELECT market FROM agent_runs WHERE id = ?', [run.id])).market, 'IN', 'PK ran by hand today: skipped; IN failed: run');
});
