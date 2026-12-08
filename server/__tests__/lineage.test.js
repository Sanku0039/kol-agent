// Where each channel and each quota unit came from, the score history, the
// per-market keyword lists with their change log, and dated rates.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { openDb } = require('../db');
const { createQuota } = require('../youtube-quota');
const { searchChannels } = require('../youtube-discovery');
const ch = require('../channels');
const work = require('../channel-work');
const agent = require('../agent');
const kolAgent = require('../kol-agent');
const fx = require('../fx');
const { fakeYouTube, fakeLlm, promptKind, startTestApp } = require('./helpers');

const REVIEW = JSON.stringify({ score: 82, verdict: 'strong', reasons: ['对口'], risks: [], audience_language: 'urdu', pitch_angle: '讲提现' });

test('quota: every call is a row tagged with run, market and keyword; the project cap is the limit', () => {
  const db = openDb(':memory:');
  let cap = 150;
  const quota = createQuota({ db, dailyLimit: 10000, cap: () => cap, now: () => new Date('2026-12-03T12:00:00Z') });
  quota.tagged({ runId: 'r1', market: 'PK' }, () => quota.tagged({ keyword: 'earning app' }, () => quota.record('search')));
  quota.record('channels');
  const rows = db.raw.prepare('SELECT day, market, keyword, endpoint, units, run_id FROM quota_ledger ORDER BY id').all().map(r => ({ ...r }));
  assert.deepEqual(rows, [
    { day: '2026-12-03', market: 'PK', keyword: 'earning app', endpoint: 'search', units: 100, run_id: 'r1' },
    { day: '2026-12-03', market: null, keyword: null, endpoint: 'channels', units: 1, run_id: null },
  ]);
  assert.equal(quota.runUsed('r1'), 100);
  assert.deepEqual(quota.status().byEndpoint, { search: 100, channels: 1 });
  assert.equal(quota.status().dailyLimit, 150);
  assert.equal(quota.canCall('search').allowed, false, '101 + 100 > 150');
  cap = null;
  assert.equal(quota.canCall('search').allowed, true, 'without a cap the API limit applies');
  db.close();
});

test('quota: the day is the Pacific day, daylight saving included, not a fixed UTC-8', () => {
  const { pacificDay } = require('../youtube-quota');
  // July: PDT is UTC-7, so 07:30 UTC is already 00:30 on the 1st (UTC-8 would say the 30th).
  assert.equal(pacificDay(new Date('2026-07-01T07:30:00Z')), '2026-07-01');
  // December: PST is UTC-8, so 07:30 UTC is still 23:30 on the 30th.
  assert.equal(pacificDay(new Date('2026-12-01T07:30:00Z')), '2026-11-30');
  assert.equal(pacificDay(new Date('2026-12-01T08:00:00Z')), '2026-12-01');
});

test('quota: a booking must be a positive whole number of units', () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db });
  assert.throws(() => quota.record('search', 0), /positive whole number/);
  assert.throws(() => quota.record('search', 0.5), /positive whole number/);
  assert.throws(() => quota.record('comments'), /Unknown YouTube endpoint/);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM quota_ledger').get().n, 0);
  db.close();
});

test('agent run: when the quota is used up the run stops cleanly with its own status', async () => {
  const t = await startTestApp({ overrides: { llm: fakeLlm(() => REVIEW) } });
  try {
    await agent.saveAgentSettings(t.deps.db, { daily_quota_cap: 150 });
    t.deps.youtube = fakeYouTube([{ id: 'UCQ', title: 'Q', country: 'PK' }], { quota: t.deps.quota });
    // 100 already used today: the next search (100) does not fit under 150.
    t.deps.quota.record('search');
    // fakeYouTube books without checking; check first, like the real client.
    const yt = t.deps.youtube;
    for (const name of ['search', 'searchPage']) {
      const fn = yt[name];
      yt[name] = async (args) => {
        if (!t.deps.quota.canCall('search').allowed) { const e = new Error('quota'); e.code = 'QUOTA_EXHAUSTED'; throw e; }
        return fn(args);
      };
    }
    const run = await agent.startRun(t.deps, 'manual', 'PK');
    await run.done;
    const r = agent.runRow(await t.deps.db.queryOne('SELECT * FROM agent_runs WHERE id = ?', [run.id]));
    assert.equal(r.status, 'quota_exhausted');
    assert.equal(r.error, null);
    assert.equal(r.steps[0].status, 'skipped');
    assert.equal(r.steps[1].status, 'stopped');
    assert.equal(r.steps[1].detail.quota_exhausted, true);
    assert.deepEqual(r.steps.slice(2).map(x => x.status), ['skipped', 'skipped', 'skipped', 'skipped']);
  } finally {
    await t.close();
  }
});

test('search: every keyword that returns a channel is a hit; the first finds it, with its arm', async () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db });
  const yt = fakeYouTube([
    { id: 'UC1', title: 'Only A', country: 'PK', keyword: 'alpha' },
    { id: 'UC2', title: 'Both', country: 'PK' }, // every keyword returns it
    { id: 'UC3', title: 'Only B', country: 'PK', keyword: 'beta' },
  ], { quota });
  yt.quota = quota;
  const res = await quota.tagged({ runId: 'run-1' }, () => searchChannels(yt, { keywords: ['alpha', 'beta'], markets: ['PK'] }));
  const both = res.channels.find(c => c.youtube_id === 'UC2');
  assert.deepEqual(both.hits, [{ keyword: 'alpha', market: 'PK' }, { keyword: 'beta', market: 'PK' }]);

  const searchId = await ch.createSearch(db, { source: 'agent', runId: 'run-1', markets: ['PK'], keywords: ['alpha', 'beta'] });
  const arms = { alpha: 'fixed', beta: 'agent' };
  await ch.upsertChannels(db, { searchId, runId: 'run-1', channels: res.channels, armOf: (k) => arms[k] });
  const hits = db.raw.prepare(`SELECT c.youtube_id, h.keyword, h.was_new FROM search_hits h JOIN channels c ON c.id = h.channel_id
    ORDER BY c.youtube_id, h.keyword`).all().map(r => [r.youtube_id, r.keyword, r.was_new]);
  assert.deepEqual(hits, [['UC1', 'alpha', 1], ['UC2', 'alpha', 1], ['UC2', 'beta', 0], ['UC3', 'beta', 1]]);
  const lineage = Object.fromEntries(db.raw.prepare('SELECT youtube_id, found_keyword, found_run_id, arm FROM channels').all()
    .map(r => [r.youtube_id, [r.found_keyword, r.found_run_id, r.arm]]));
  assert.deepEqual(lineage, { UC1: ['alpha', 'run-1', 'fixed'], UC2: ['alpha', 'run-1', 'fixed'], UC3: ['beta', 'run-1', 'agent'] });

  // Quota: the searches carry their keyword, everything carries the run.
  const q = db.raw.prepare("SELECT keyword, SUM(units) AS u FROM quota_ledger WHERE run_id = 'run-1' AND endpoint = 'search' GROUP BY keyword ORDER BY keyword").all();
  assert.deepEqual(q.map(r => [r.keyword, r.u]), [['alpha', 100], ['beta', 100]]);

  // A later search that sees them again: hits, nothing new, lineage kept.
  const s2 = await ch.createSearch(db, { source: 'manual', markets: ['PK'], keywords: ['beta'] });
  const again = await searchChannels(yt, { keywords: ['beta'], markets: ['PK'] });
  const saved = await ch.upsertChannels(db, { searchId: s2, channels: again.channels });
  assert.equal(saved.inserted.length, 0);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM search_hits WHERE search_id = ? AND was_new = 0', ).get(s2).n, 2);
  assert.equal(db.raw.prepare("SELECT arm FROM channels WHERE youtube_id = 'UC3'").get().arm, 'agent');
  db.close();
});

test('score history: each scoring keeps the exact model input, its hash and the raw output', async () => {
  const db = openDb(':memory:');
  await db.exec("INSERT INTO channels (id, url, name, country, description, rule_score, created_at) VALUES ('c1', 'u1', 'One', 'PK', 'earning tips', 60, '2026-12-01')");
  await db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('c2', 'u2', 'Two', 'PK', '2026-12-01')");
  const llm = fakeLlm((args) => (args.messages[0].content.includes('name: One') ? REVIEW : 'not json'));
  const rows = await ch.listCandidates(db);
  const r = await work.reviewChannels({ db, llm }, rows, { evidence: {} });
  assert.deepEqual([r.reviewed, r.errors], [1, 1]);

  const h = db.raw.prepare('SELECT * FROM score_history ORDER BY channel_id').all();
  assert.equal(h.length, 2);
  assert.equal(h[0].status, 'done');
  assert.equal(h[0].score, 82);
  assert.equal(h[0].prompt_version, 'offerwall-fit-v3');
  assert.equal(h[0].output, REVIEW);
  const input = JSON.parse(h[0].input);
  assert.equal(input.system, llm.calls.find(c => c.messages[0].content.includes('name: One')).system);
  assert.match(input.messages[0].content, /name: One/);
  assert.equal(h[0].input_hash, crypto.createHash('sha256').update(h[0].input).digest('hex'));
  assert.equal(h[1].status, 'error');
  assert.equal(h[1].output, 'not json', 'the unparseable answer is kept');
  assert.ok(h[1].input);

  // Scoring again appends; scores keeps one row per channel.
  await work.reviewChannels({ db, llm }, rows.slice(0, 1), { evidence: {} });
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM score_history WHERE channel_id = 'c1'").get().n, 2);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM scores WHERE channel_id = 'c1'").get().n, 1);
  db.close();
});

test('keyword lists: one fixed and one agent list per market, switching market keeps them', async () => {
  const db = openDb(':memory:');
  // Old shape → that market's fixed list.
  const legacy = kolAgent.cleanAgentSettings({ market: 'IN', keywords: ['a', 'b', 'a '] });
  assert.deepEqual(legacy.markets.IN, { fixed: ['a', 'b'], agent: [] });
  assert.deepEqual(legacy.markets.PK.fixed, kolAgent.DEFAULT_KEYWORDS.PK);

  await agent.saveAgentSettings(db, { market: 'PK', keywords: ['pk one', 'pk two'] });
  await agent.saveAgentSettings(db, { market: 'IN', keywords: ['in one'] });
  const s = await agent.saveAgentSettings(db, { market: 'PK' });
  assert.deepEqual(s.keywords, ['pk one', 'pk two'], 'PK list survives a trip to IN');
  assert.deepEqual(s.markets.IN.fixed, ['in one']);

  // The agent list: never a fixed keyword again, together at most 20.
  const t = await agent.saveAgentSettings(db, { markets: { PK: { agent: ['pk one', 'agent kw'] } } }, { actor: 'agent', reason: 'test', runId: 'run-9' });
  assert.deepEqual(t.markets.PK.agent, ['agent kw']);
  assert.deepEqual(kolAgent.runKeywords(t, 'PK'), [{ keyword: 'pk one', arm: 'fixed' }, { keyword: 'pk two', arm: 'fixed' }, { keyword: 'agent kw', arm: 'agent' }]);
  const many = kolAgent.cleanAgentSettings({ markets: { PK: { fixed: Array.from({ length: 18 }, (_, i) => `f${i}`), agent: ['x', 'y', 'z'] } } });
  assert.deepEqual(many.markets.PK.agent, ['x', 'y']);

  assert.equal(kolAgent.cleanAgentSettings({}).daily_quota_cap, 8000);
  assert.equal(kolAgent.cleanAgentSettings({}).run_quota_budget, 1000);
  assert.equal(kolAgent.cleanAgentSettings({ daily_quota_cap: 500, run_quota_budget: 900 }).run_quota_budget, 500, 'a run never gets more than the day');
  db.close();
});

test('keyword changes: every add and retire is logged; one can be undone once', async () => {
  const db = openDb(':memory:');
  await agent.saveAgentSettings(db, { market: 'BD', keywords: ['one', 'two'] });
  await agent.saveAgentSettings(db, { market: 'BD', keywords: ['two', 'three'] }, { reason: 'swap' });
  const log = db.raw.prepare("SELECT market, arm, keyword, action, actor, reason FROM keyword_changes WHERE market = 'BD' ORDER BY id").all().map(r => ({ ...r }));
  const defaults = kolAgent.DEFAULT_KEYWORDS.BD;
  // First save: defaults → [one, two]; second: one out, three in.
  assert.deepEqual(log.slice(-2), [
    { market: 'BD', arm: 'fixed', keyword: 'three', action: 'add', actor: 'human', reason: 'swap' },
    { market: 'BD', arm: 'fixed', keyword: 'one', action: 'retire', actor: 'human', reason: 'swap' },
  ]);
  assert.equal(log.filter(r => r.action === 'retire' && defaults.includes(r.keyword)).length, defaults.length);

  const retired = db.raw.prepare("SELECT id FROM keyword_changes WHERE keyword = 'one' AND action = 'retire'").get().id;
  const back = await agent.rollbackKeywordChange(db, retired);
  assert.deepEqual(back.markets.BD.fixed, ['two', 'three', 'one']);
  const undo = db.raw.prepare('SELECT action, reverts_id, reason FROM keyword_changes ORDER BY id DESC LIMIT 1').get();
  assert.deepEqual({ ...undo }, { action: 'add', reverts_id: retired, reason: `undo #${retired}` });
  await assert.rejects(() => agent.rollbackKeywordChange(db, retired), /already undone/);
  db.close();
});

test('agent run: searches the market\'s lists, tags channels and quota with the run', async () => {
  const llm = fakeLlm((args) => (promptKind(args) === 'review' ? REVIEW : '{}'));
  const t = await startTestApp({ overrides: { llm } });
  try {
    const yt = fakeYouTube([{ id: 'UCA', title: 'Fixed hit', country: 'BD', keyword: 'taka' }, { id: 'UCB', title: 'Agent hit', country: 'BD', keyword: 'bkash' }], { quota: t.deps.quota });
    t.deps.youtube = yt;
    await agent.saveAgentSettings(t.deps.db, { market: 'BD', keywords: ['taka income'], markets: { BD: { agent: ['bkash app'] } } });
    await agent.saveAgentSettings(t.deps.db, { market: 'PK' });
    const run = await agent.startRun(t.deps, 'manual', 'BD');
    await run.done;
    const row = await t.deps.db.queryOne('SELECT market, keywords FROM agent_runs WHERE id = ?', [run.id]);
    assert.equal(row.market, 'BD');
    assert.deepEqual(JSON.parse(row.keywords), ['taka income', 'bkash app']);
    const arms = Object.fromEntries(t.deps.db.raw.prepare('SELECT youtube_id, arm, found_run_id FROM channels').all().map(r => [r.youtube_id, [r.arm, r.found_run_id]]));
    assert.deepEqual(arms, { UCA: ['fixed', run.id], UCB: ['agent', run.id] });
    const q = t.deps.db.raw.prepare('SELECT COUNT(*) AS n, SUM(run_id IS NULL) AS untagged, MIN(market) AS market FROM quota_ledger').get();
    assert.ok(q.n > 0);
    assert.equal(q.untagged, 0, 'every call of the run carries its id');
    assert.equal(q.market, 'BD');
    const res = await t.call('POST', '/agent/runs', { market: 'XX' });
    assert.equal(res.body.code, 'BAD_MARKET');
  } finally {
    await t.close();
  }
});

test('fx: a new rate applies from its day on; earlier days keep theirs', async () => {
  const t = await startTestApp();
  try {
    const db = t.deps.db;
    assert.equal(await fx.rateOn(db, 'PKR', '2026-11-01'), 41);
    await fx.recordRate(db, 'PKR', 39, { effectiveDate: '2026-12-01' });
    assert.equal(await fx.rateOn(db, 'PKR', '2026-11-30'), 41);
    assert.equal(await fx.rateOn(db, 'PKR', '2026-12-01'), 39);
    // Changing the rate in settings adds a row and leaves the ROI settings as before.
    const r = await t.call('PUT', '/deals/settings', { rates: { INR: 11.5 } });
    assert.equal(r.body.rates.INR, 11.5);
    const rows = db.raw.prepare("SELECT rate, note FROM fx_rates WHERE currency = 'INR' ORDER BY id").all();
    assert.deepEqual(rows.map(x => x.rate), [12, 11.5]);
    assert.equal(await fx.rateOn(db, 'INR', '2000-06-01'), 12);
  } finally {
    await t.close();
  }
});
