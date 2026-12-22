// The ROI analysis: intervals, the analysis basis (mature, settled, ratio
// of totals, dated rates), reward layers, the reconciliation with the ROI
// page's own code, and the frozen weekly snapshots.
const test = require('node:test');
const assert = require('node:assert/strict');
const { wilson, bootstrapDeals, rng } = require('../roi-stats');
const { analyze, roiFeedback } = require('../roi-analysis');
const snapshots = require('../roi-snapshots');
const deals = require('../deals');
const { demoConfig, demoDeps, seed } = require('../demo');
const { startTestApp } = require('./helpers');

const NOW = '2026-12-07T00:00:00Z';
const daysAgo = (n) => new Date(Date.parse(NOW) - n * 86400000).toISOString();
const dayAgo = (n) => daysAgo(n).slice(0, 10);

/** loadData()-shaped input, with only what a test needs. */
function data({ channels = [], emails = [], dealRows = [], weeks = {}, fx = [], rates = { PKR: 40, INR: 12, BDT: 17 }, lineageSince = null, quota = [], hits = [], drops = [] } = {}) {
  return {
    channels: channels.map(c => ({ market: 'PK', tier: 'P1', tier_source: 'ai', prompt_version: 'v3', has_email: true, arm: 'legacy', found_keyword: null, found_at: daysAgo(60), ...c })),
    emails,
    deals: dealRows.map(d => ({ market: 'PK', currency: 'PKR', prepay_pkr: 0, paid_pkr: 0, users: 0, estimated: 0, excluded: 0, deal_date: dayAgo(60), tier_at_signing: 'P1', priority_source_at_signing: 'ai', channel_id: null, ...d })),
    weeksByDeal: new Map(Object.entries(weeks)),
    fx,
    rates,
    lineageSince,
    quota,
    hits,
    drops,
  };
}
const PARAMS = { now: NOW, bootstrap_iterations: 500 };
const week = (pay_date, amount_pkr) => ({ pay_date, amount_pkr, counted: 1 });

test('creator sensitivity removes all repeat orders, keeping zero conversions and excluding other cohorts', () => {
  const report = (changed = {}) => analyze(data({ dealRows: [
    { id: 'a', channel_id: 'one', paid_pkr: 4000, users: 10 },
    { id: 'b', channel_id: 'one', paid_pkr: 4000, users: 0 },
    { id: 'c', channel_id: 'two', paid_pkr: 2000, users: 10, ...changed },
    { id: 'd', channel_id: 'three', users: 500, excluded: 1 },
    { id: 'e', channel_id: 'four', users: 500, deal_date: dayAgo(2) },
    { id: 'f', channel_id: 'five', users: 500, tier_at_signing: 'P3' },
    { id: 'g', channel_id: 'six', users: 500, market: 'IN' },
  ], weeks: Object.fromEntries(Array.from('abcdefg', id => [id, [week(dayAgo(5), 0)]])) }), PARAMS).markets.PK.tiers;
  const tiers = report();
  assert.equal(tiers.P1.deals.cost_per_user, 12.5);
  assert.deepEqual(tiers.P1.creator_sensitivity, { creators: 2, unlinked: 0, range: [5, 20], zero_users: false });
  assert.equal(tiers.P3.creator_sensitivity.range, null);
  const noUsers = report({ users: 0 }).P1.creator_sensitivity;
  assert.equal(noUsers.range, null);
  assert.equal(noUsers.zero_users, true);
  const missing = report({ channel_id: null }).P1.creator_sensitivity;
  assert.equal(missing.unlinked, 1);
  assert.equal(missing.range, null);
});

test('the scoring page reads market results from the frozen snapshot', async t => {
  const app = await startTestApp();
  t.after(() => app.close());
  await snapshots.createSnapshot(app.deps.db);
  const r = await app.call('GET', '/scoring');
  assert.equal(r.status, 200);
  assert.equal(r.body.calibration.tiers.P1.creator_sensitivity.creators, 0);
  for (const market of ['PK', 'IN', 'BD']) {
    assert.equal(r.body.calibration.markets[market].P3.creator_sensitivity.range, null);
  }
});

test('wilson: known intervals, and none without a sample', () => {
  const w = wilson(5, 10);
  assert.ok(Math.abs(w.lo - 0.2366) < 1e-4 && Math.abs(w.hi - 0.7634) < 1e-4);
  const z = wilson(0, 10);
  assert.equal(z.lo, 0);
  assert.ok(Math.abs(z.hi - 0.2775) < 1e-4, 'never below 0, and wide at a small n');
  assert.deepEqual(wilson(0, 0), { rate: null, lo: null, hi: null, k: 0, n: 0 });
  assert.equal(wilson(20, 20).hi, 1);
});

test('bootstrap: the same seed gives the same interval; cost per user is a ratio of totals', () => {
  const list = Array.from({ length: 12 }, (_, i) => ({ cost: 100 + 37 * i, users: 1 + ((i * 7) % 13) }));
  const a = bootstrapDeals(list, { iterations: 1000, seed: 7 });
  assert.deepEqual(bootstrapDeals(list, { iterations: 1000, seed: 7 }), a);
  assert.notDeepEqual(bootstrapDeals(list, { iterations: 1000, seed: 8 }).cost_per_user, a.cost_per_user);
  const point = list.reduce((x, d) => x + d.cost, 0) / list.reduce((x, d) => x + d.users, 0);
  assert.ok(a.cost_per_user[0] <= point && point <= a.cost_per_user[1]);
  assert.equal(rng(1)(), rng(1)());

  // In the analysis: Σ cost ÷ Σ users = 200 / 100 = 2, not the mean of 100 and 1.01.
  const r = analyze(data({
    dealRows: [{ id: 'a', prepay_pkr: 4000, users: 1 }, { id: 'b', prepay_pkr: 4000, users: 99 }],
    weeks: { a: [week(dayAgo(50), 0)], b: [week(dayAgo(50), 0)] },
  }), PARAMS);
  const d = r.markets.PK.tiers.P1.deals;
  assert.equal(d.cost_per_user, 2);
  assert.equal(d.fee_per_deal, 100);
  assert.equal(d.users_per_deal, 50);
});

test('maturity: a deal signed less than 4 weeks ago is left out of cost per user, and counted', () => {
  const r = analyze(data({
    dealRows: [
      { id: 'old', prepay_pkr: 4000, users: 10, deal_date: dayAgo(40) },
      { id: 'young', prepay_pkr: 4000, users: 50, deal_date: dayAgo(20) },
    ],
    weeks: { old: [week(dayAgo(30), 0)], young: [week(dayAgo(13), 0)] },
  }), PARAMS);
  const t = r.markets.PK.tiers.P1;
  assert.equal(t.deals.deals, 1);
  assert.equal(t.deals.cost_per_user, 10);
  assert.equal(t.deals_not_mature, 1);
  const longer = analyze(data({ dealRows: [{ id: 'old', prepay_pkr: 4000, users: 10, deal_date: dayAgo(40) }], weeks: { old: [week(dayAgo(30), 0)] } }), { ...PARAMS, mature_weeks: 8 });
  assert.equal(longer.markets.PK.tiers.P1.deals.deals, 0, 'the maturity is a parameter');
});

test('dated rates: each week converts at its own rate; the reconciliation shows the difference and balances', () => {
  const fx = [{ id: 1, currency: 'PKR', effective_date: '2000-01-01', rate: 40 }, { id: 2, currency: 'PKR', effective_date: dayAgo(45), rate: 50 }];
  const r = analyze(data({
    rates: { PKR: 50, INR: 12, BDT: 17 },
    fx,
    // Prepay 4,000 signed at 40 → ¥100; the week at 50 → ¥80. At today's 50: ¥160.
    dealRows: [{ id: 'a', prepay_pkr: 4000, paid_pkr: 4000, users: 18, deal_date: dayAgo(60) }],
    weeks: { a: [week(dayAgo(40), 4000)] },
  }), PARAMS);
  const rec = r.markets.PK.reconciliation;
  const row = (k) => rec.rows.find(x => x.key === k);
  assert.equal(row('roi_page').cost_cny, 160);
  assert.equal(row('dated_fx').cost_cny, 20);
  assert.equal(row('analysis').cost_cny, 180);
  assert.equal(r.markets.PK.tiers.P1.deals.cost_per_user, 10);
  assert.equal(rec.balanced, true);
});

test('reply rate: replies within 7 days, over emails sent at least 7 days ago', () => {
  const r = analyze(data({
    channels: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }],
    emails: [
      { channel_id: 'c1', sent_at: daysAgo(20), reply_at: daysAgo(18) }, // in time
      { channel_id: 'c2', sent_at: daysAgo(20), reply_at: daysAgo(10) }, // 10 days later: no
      { channel_id: 'c3', sent_at: daysAgo(20), reply_at: null },
      { channel_id: 'c4', sent_at: daysAgo(3), reply_at: daysAgo(2) }, // too recent to count
    ],
  }), PARAMS);
  const f = r.markets.PK.tiers.P1.funnel;
  assert.equal(f.sent, 4);
  assert.deepEqual([f.reply.k, f.reply.n], [1, 3]);
});

test('rewards: R2 with enough settled deals, else R1 with enough emails, else R0', () => {
  const chans = Array.from({ length: 25 }, (_, i) => ({ id: `c${i}` }));
  const emails = chans.map((c, i) => ({ channel_id: c.id, sent_at: daysAgo(30), reply_at: i < 10 ? daysAgo(29) : null }));
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ id: `d${i}`, prepay_pkr: 4000, users: 10 }));
  const wk = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${i}`, [week(dayAgo(50), 0)]]));
  const few = analyze(data({ channels: chans, emails, dealRows: mk(3), weeks: wk(3) }), PARAMS).markets.PK.tiers.P1.reward;
  assert.equal(few.layer, 'R1');
  assert.equal(few.value, 0.4);
  assert.match(few.fallback[0], /R2: 3 < 8/);
  const many = analyze(data({ channels: chans, emails, dealRows: mk(8), weeks: wk(8) }), PARAMS).markets.PK.tiers.P1.reward;
  assert.equal(many.layer, 'R2');
  assert.equal(many.value, 10);
  const none = analyze(data({ channels: chans.slice(0, 5), emails: emails.slice(0, 5) }), PARAMS).markets.PK.tiers.P1.reward;
  assert.equal(none.layer, null, 'no quota at tier level: nothing to fall back to');
});

test('excluded deals: out of every figure, in the sensitivity result and the data quality count', () => {
  const r = analyze(data({
    dealRows: [{ id: 'a', prepay_pkr: 4000, users: 10 }, { id: 'x', prepay_pkr: 40000, users: 10, excluded: 1 }],
    weeks: { a: [week(dayAgo(50), 0)], x: [week(dayAgo(50), 0)] },
    drops: [{ market: 'PK', currency: 'PKR', rate: 40, deals: [{ cost: 8000, users: 0 }] }],
  }), PARAMS);
  const m = r.markets.PK;
  assert.equal(m.tiers.P1.deals.cost_per_user, 10);
  assert.equal(m.data_quality.excluded, 1);
  assert.equal(m.data_quality.excluded_history, 1);
  assert.equal(m.sensitivity.with_excluded, (100 + 1000 + 200) / 20);
  assert.equal(m.sensitivity.added_deals, 2);
});

test('keywords: rows only from the lineage date, first-found and any-hit, R0 per 100 units, no R2', () => {
  const since = daysAgo(10);
  const r = analyze(data({
    lineageSince: since,
    channels: [{ id: 'old', arm: 'legacy' }, { id: 'n1', arm: 'fixed', found_at: daysAgo(5) }, { id: 'n2', arm: 'fixed', found_at: daysAgo(5), has_email: false }],
    hits: [
      { channel_id: 'n1', keyword: 'kw a', market: 'PK', was_new: 1 },
      { channel_id: 'n2', keyword: 'kw a', market: 'PK', was_new: 1 },
      { channel_id: 'n1', keyword: 'kw b', market: 'PK', was_new: 0 },
    ],
    quota: [{ market: 'PK', keyword: 'kw a', units: 202, searches: 2 }, { market: 'PK', keyword: 'kw b', units: 101, searches: 1 }],
  }), { ...PARAMS, tier_close_rates: { P1: 0.5, P2: 0.2, P3: 0.05 } });
  assert.equal(r.keywords.since, since);
  assert.equal(r.tier_close_rates.source, 'given');
  assert.equal(r.keywords.legacy.PK.funnel.found, 1);
  const a = r.keywords.rows.find(x => x.keyword === 'kw a');
  const b = r.keywords.rows.find(x => x.keyword === 'kw b');
  assert.deepEqual([a.first_found.channels, a.any_hit.channels, a.first_found.with_email], [2, 2, 1]);
  assert.deepEqual([b.first_found.channels, b.any_hit.channels], [0, 1]);
  // n1 is P1 with an email (0.5 expected deals), n2 has no email (0): 0.5 per 202 units.
  assert.equal(a.first_found.expected_deals, 0.5);
  assert.equal(a.r0.value, round4((0.5 * 100) / 202));
  assert.equal(a.searches, 2);
  assert.equal(a.reward.layer, 'R0');
  assert.ok(!r.keywords.rows.some(x => x.reward.layer === 'R2'));
  assert.ok(r.notes.includes('keyword_r2_from_lineage_date'));
});
const round4 = (x) => Math.round(x * 1e4) / 1e4;

test('reconciliation: on the ROI page basis the totals equal the ROI page\'s own code, market by market', async () => {
  const { summarize } = await import('../../client/src/utils/dealStats.js');
  const deps = demoDeps(demoConfig({}));
  await seed(deps);
  const db = deps.db;
  // Make the rates differ from the defaults, as an operator would.
  await db.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('roi', ?)", [JSON.stringify({ rates: { PKR: 39.5, INR: 11.8 } })]);
  const r = await roiFeedback(db, { bootstrap_iterations: 200 });
  const { deals: list } = await deals.listDeals(db);
  const settings = { rates: { PKR: 39.5, INR: 11.8, BDT: 17 }, cny_rate: 39.5, target_cny: 20 };
  for (const m of ['PK', 'IN', 'BD', 'all']) {
    const page = summarize(list.filter(d => (m === 'all' || d.market === m) && !d.estimated && d.payments.length), settings);
    const row = r.markets[m].reconciliation.rows.find(x => x.key === 'roi_page');
    assert.equal(row.deals, page.deals, `${m} deals`);
    assert.equal(row.users, page.users, `${m} users`);
    // Each deal is rounded to the cent once: at most half a cent per deal apart.
    assert.ok(Math.abs(row.cost_cny - page.cost_cny) <= row.deals * 0.005, `${m} cost ${row.cost_cny} vs ${page.cost_cny}`);
    assert.equal(r.markets[m].reconciliation.balanced, true);
  }
  assert.ok(r.markets.all.reconciliation.rows.find(x => x.key === 'not_mature').deals < 0, 'the demo has young deals');
  // Every deal in the table is accounted for.
  const n = (await db.queryOne('SELECT COUNT(*) AS n FROM deals')).n;
  assert.equal(r.markets.all.reconciliation.rows[0].deals, n);
  db.close();
});

test('snapshots: frozen as computed, served by the API, one a week', async () => {
  const t = await startTestApp();
  try {
    const db = t.deps.db;
    const now = new Date(NOW);
    assert.equal(await snapshots.snapshotDue(db, now), true);
    const s = await snapshots.snapshotTick(db, now);
    assert.ok(s.id);
    assert.equal(await snapshots.snapshotTick(db, new Date(Date.parse(NOW) + 6 * 86400000)), null, 'not again within the week');
    assert.ok(await snapshots.snapshotTick(db, new Date(Date.parse(NOW) + 7 * 86400000)), 'a week later');

    const first = await t.call('GET', `/analytics/roi-feedback?snapshot=${s.id}`);
    assert.equal(first.status, 200);
    assert.equal(first.body.source, 'snapshot');
    assert.equal(first.body.generated_at, NOW.replace('Z', '.000Z'));
    assert.equal(first.body.snapshots.length, 2);
    const live = await t.call('GET', '/analytics/roi-feedback');
    assert.equal(live.body.source, 'live');
    assert.ok(live.body.markets.PK.tiers.P1.funnel);
    assert.equal((await t.call('GET', '/analytics/roi-feedback?snapshot=999')).status, 404);

    // Same data, same parameters, same seed: the same numbers.
    const a = await roiFeedback(db, { now: NOW });
    const b = await roiFeedback(db, { now: NOW });
    assert.deepEqual(a, b);
  } finally {
    await t.close();
  }
});

test('markets add up: channels outside PK/IN/BD are an "unknown" row, so all = the sum of rows', () => {
  const r = analyze(data({
    channels: [{ id: 'a', market: 'PK' }, { id: 'b', market: 'IN', tier: 'P2' }, { id: 'c', market: 'unknown', tier: 'P3' }, { id: 'd', market: 'unknown', has_email: false }],
  }), PARAMS);
  for (const t of ['P1', 'P2', 'P3', 'all']) {
    for (const k of ['found', 'with_email']) {
      const parts = ['PK', 'IN', 'BD', 'unknown'].reduce((a, m) => a + r.markets[m].tiers[t].funnel[k], 0);
      assert.equal(r.markets.all.tiers[t].funnel[k], parts, `${t} ${k}`);
    }
  }
  assert.equal(r.markets.unknown.tiers.all.funnel.found, 2);
});

test('small samples: below 8 settled deals only the point estimate, marked; Wilson intervals stay', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ id: `d${i}`, prepay_pkr: 4000 + 400 * i, users: 10 + i }));
  const wk = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${i}`, [week(dayAgo(50), 0)]]));
  const few = analyze(data({ dealRows: mk(3), weeks: wk(3), channels: [{ id: 'c' }], emails: [{ channel_id: 'c', sent_at: daysAgo(20), reply_at: null }] }), PARAMS).markets.PK.tiers.P1;
  assert.equal(few.deals.ci, 'insufficient_sample_n_3');
  assert.equal(few.deals.cost_per_user_ci, null);
  assert.equal(few.deals.fee_per_deal_ci, null);
  assert.equal(few.deals.users_per_deal_ci, null);
  assert.ok(few.deals.cost_per_user > 0, 'the point estimate is still given');
  assert.ok(few.funnel.reply.hi > 0, 'the Wilson interval is still given');
  const many = analyze(data({ dealRows: mk(8), weeks: wk(8) }), PARAMS).markets.PK.tiers.P1.deals;
  assert.equal(many.ci, 'bootstrap_95');
  assert.equal(many.cost_per_user_ci.length, 2);
});

test('reconciliation: from every deal in the table to the analysis basis, adding up to the cent', () => {
  // Amounts that do not divide evenly by the rate (41): each deal rounds once.
  const r = analyze(data({
    rates: { PKR: 41, INR: 12, BDT: 17 },
    fx: [{ id: 1, currency: 'PKR', effective_date: '2000-01-01', rate: 41 }],
    dealRows: [
      { id: 'a', prepay_pkr: 1001, users: 7, deal_date: dayAgo(60) },
      { id: 'b', prepay_pkr: 2003, users: 3, deal_date: dayAgo(60) },
      { id: 'c', prepay_pkr: 3007, users: 5, deal_date: dayAgo(10) },  // settled, young
      { id: 'd', prepay_pkr: 999, users: 9, estimated: 1 },
      { id: 'e', prepay_pkr: 500, users: 0 },                          // no weeks: not settled
      { id: 'f', prepay_pkr: 90000, users: 2, excluded: 1 },
    ],
    weeks: { a: [week(dayAgo(50), 0)], b: [week(dayAgo(50), 0)], c: [week(dayAgo(3), 0)], d: [week(dayAgo(50), 0)], f: [week(dayAgo(50), 0)] },
  }), PARAMS);
  const rows = r.markets.PK.reconciliation.rows;
  assert.deepEqual(rows.map(x => x.key), ['all_deals', 'excluded', 'estimated', 'not_settled', 'roi_page', 'not_mature', 'dated_fx', 'analysis']);
  assert.deepEqual(rows.map(x => x.deals), [6, -1, -1, -1, 3, -1, 0, 2]);
  const cents = (pkr) => Math.round((pkr * 100) / 41);
  assert.equal(rows[0].cost_cents, [1001, 2003, 3007, 999, 500, 90000].reduce((a, x) => a + cents(x), 0));
  assert.equal(rows.find(x => x.key === 'roi_page').cost_cents, cents(1001) + cents(2003) + cents(3007));
  assert.equal(rows.find(x => x.key === 'analysis').cost_cents, cents(1001) + cents(2003));
  assert.equal(r.markets.PK.reconciliation.balanced, true);
  for (const x of rows) assert.ok(Number.isInteger(x.cost_cents));
});

test('deals outside the email funnel: a deal with a channel that never got the email is counted apart', () => {
  const r = analyze(data({
    channels: [{ id: 'mailed' }, { id: 'whatsapp' }],
    emails: [{ channel_id: 'mailed', sent_at: daysAgo(40), reply_at: daysAgo(39), cooperated_at: daysAgo(35) }],
    dealRows: [{ id: 'a', channel_id: 'mailed', prepay_pkr: 4000, users: 10 }, { id: 'b', channel_id: 'whatsapp', prepay_pkr: 4000, users: 10 }],
    weeks: { a: [week(dayAgo(50), 0)], b: [week(dayAgo(50), 0)] },
  }), PARAMS);
  const t = r.markets.PK.tiers.P1;
  assert.deepEqual([t.funnel.cooperated.k, t.funnel.cooperated.n], [1, 1], 'only the emailed channel is in the funnel');
  assert.equal(t.deals_without_email, 1);
  assert.equal(r.markets.PK.data_quality.without_email, 1);
});

test('dated rates: a date with no rate in force converts at today\'s rate and is listed, not silent', () => {
  const r = analyze(data({
    fx: [{ id: 1, currency: 'PKR', effective_date: dayAgo(30), rate: 40 }],
    dealRows: [{ id: 'early', prepay_pkr: 4000, users: 10, deal_date: dayAgo(60) }, { id: 'late', prepay_pkr: 4000, users: 10, deal_date: dayAgo(29) }],
    weeks: { early: [week(dayAgo(20), 0)], late: [week(dayAgo(20), 0)] },
  }), PARAMS);
  const q = r.markets.PK.data_quality;
  assert.equal(q.fx_fallback, 1);
  assert.deepEqual(q.fx_fallback_deals, [{ id: 'early', dates: [dayAgo(60)] }]);
  assert.equal(r.markets.PK.tiers.P1.deals.cost_per_user, 10, 'still converted');
});

test('weekly snapshots: one per ISO week, a restart in the same week adds none', async () => {
  const t = await startTestApp();
  try {
    const db = t.deps.db;
    const mon = new Date('2026-12-07T01:00:00Z');
    assert.equal(snapshots.isoWeek(mon), '2026-W50');
    assert.ok(await snapshots.snapshotTick(db, mon));
    // "Restart": a fresh check later the same week (Sunday night) finds it.
    assert.equal(await snapshots.snapshotTick(db, new Date('2026-12-13T23:30:00Z')), null);
    assert.ok(await snapshots.snapshotTick(db, new Date('2026-12-14T00:10:00Z')), 'Monday: a new week');
    assert.equal((await db.queryOne("SELECT COUNT(*) AS n FROM roi_snapshots WHERE trigger = 'weekly'")).n, 2);
  } finally {
    await t.close();
  }
});
