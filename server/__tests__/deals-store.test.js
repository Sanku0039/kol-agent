/**
 * Integration: deal import against the fully-migrated schema (fresh SQLite
 * file in the OS temp dir): one batch, duplicate refused, undo removes it,
 * undo restores the state before the import.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { openDb } = require('../db');
const deals = require('../deals');
const { xlsxFromRows } = require('../xlsx-write');

const DB = openDb(':memory:');
const { queryOne, exec } = DB;

before(async () => {
  await exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('res-1', 'https://www.youtube.com/@demoearner', 'Demo Earner', NULL, '2026-12-01T00:00:00Z')");
});

after(() => DB.close());

const FILE = xlsxFromRows([
  ['make deal date', 'name', 'APP ID', 'Whether to make the payment for the cooperation fee', 'Video link or TG channel link', 'pre pay-money(pkr)', 'Exposure/7days and first time', 'Effective payment date and amount'],
  [46318, '@demoearner', '100001', 'done', 'https://youtu.be/x', '5200', '7.16-300', '7.7——4200（16people+600share earning）\n7.13——3100.25 (27people+1050.5share earning)'],
  [46318, '@demoguide42', '1', 'done', 'https://youtu.be/y', '2600', null, '6.30——360（3people+30.5share earning）\n7.6——3700（26people+260.5share earning）'],
  [46328, '@newguy', '2', 'Done', null, null, null, null],
], 'KOC');

test('import: one batch, settlements stored, matched to the agent\'s creator, estimates flagged', async () => {
  const r = await deals.importDeals(DB, {
    fileName: 'PK Work Log.xlsx', buffer: FILE, market: 'PK',
    monthFix: { 6: 10, 7: 11 }, estimate: true, today: '2026-12-03',
  });
  assert.equal(r.deals, 3);
  assert.equal(r.estimated, 1);
  assert.equal(r.matched, 1);

  const { imports, deals: list } = await deals.listDeals(DB);
  assert.equal(imports.length, 1);
  assert.deepEqual(imports[0].options.monthFix, { 6: 10, 7: 11 });
  const earner = list.find(d => d.name === '@demoearner');
  assert.equal(earner.channel_id, 'res-1');
  assert.equal(earner.matched_channel, 'Demo Earner');
  assert.equal(earner.users, 27);
  assert.equal(earner.total_cost_pkr, 5200 + 4200 + 3100.25);
  assert.deepEqual(earner.payments.map(p => p.pay_date), ['2026-11-07', '2026-11-13']);
  const est = list.find(d => d.name === '@newguy');
  assert.equal(est.estimated, true);
  assert.ok(est.payments.length > 0 && est.payments.every(p => p.estimated));
  assert.equal(list.find(d => d.name === '@demoguide42').estimated, false);

});

test('import: the same file twice is refused; undo removes the whole batch', async () => {
  await assert.rejects(
    () => deals.importDeals(DB, { fileName: 'x.xlsx', buffer: FILE }),
    (e) => e.code === 'ALREADY_IMPORTED'
  );
  const { imports } = await deals.listDeals(DB);
  assert.equal(await deals.undoImport(DB, imports[0].id), true);
  const after = await deals.listDeals(DB);
  assert.equal(after.deals.length, 0);
  assert.equal(after.imports.length, 0);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM deal_weeks')).n, 0);
  // After an undo the same file can come in again.
  const again = await deals.importDeals(DB, { fileName: 'x.xlsx', buffer: FILE, monthFix: { 6: 10, 7: 11 } });
  assert.equal(again.deals, 3);
});

test('import: the drop rule removes expensive deals before estimating and is recorded on the batch', async () => {
  const { imports } = await deals.listDeals(DB);
  for (const i of imports) await deals.undoImport(DB, i.id);
  // Guide: (2600 + 360 + 3700) / 26 users / 41 ≈ ¥6; Earner: (5200 + 7300.25) / 27 / 41 ≈ ¥11
  const r = await deals.importDeals(DB, { fileName: 'x.xlsx', buffer: FILE, monthFix: { 6: 10, 7: 11 }, dropOverCny: 10, rate: 41, estimate: true, today: '2026-12-03' });
  assert.equal(r.deals, 2);
  assert.deepEqual(r.dropped.map(d => d.name), ['@demoearner']);
  const after = await deals.listDeals(DB);
  assert.deepEqual(after.imports[0].options.drop.deals.map(d => d.name), ['@demoearner']);
  assert.equal(after.imports[0].estimate_basis.settled, 1); // the average comes from the kept deal only
  // The dropped deal is stored, marked excluded, and every read skips it.
  const ex = await queryOne("SELECT excluded, excluded_reason, tier_at_signing FROM deals WHERE name = '@demoearner'");
  assert.deepEqual({ ...ex }, { excluded: 1, excluded_reason: 'over_cost_per_user:10', tier_at_signing: 'P3' });
  assert.ok(!after.deals.some(d => d.name === '@demoearner'));
  assert.equal(after.deals.length, 2);
  const created = await deals.createDeal(DB, { channelId: 'res-1', appId: '100001', dealDate: '2026-12-01', prepay: 0 });
  assert.ok(created.id, 'an excluded deal does not hold its APP ID');
  await deals.deleteDeal(DB, created.id);
  // Undoing the batch removes the excluded deal too.
  await deals.undoImport(DB, after.imports[0].id);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM deals')).n, 0);
});

test('import: currency by market, and a real log replaces the generated batch of the same market only', async () => {
  for (const i of (await deals.listDeals(DB)).imports) await deals.undoImport(DB, i.id);
  const inFile = xlsxFromRows([
    ['make deal date', 'name', 'APP ID', 'status', 'link', 'pre pay-money', 'exposure', 'Effective payment date and amount'],
    [46318, '@rahul', '1', 'done', null, '2000', null, '10.30——900（10people+50share earning）'],
  ]);
  const pkFile = xlsxFromRows([
    ['make deal date', 'name', 'APP ID', 'status', 'link', 'pre pay-money', 'exposure', 'Effective payment date and amount'],
    [46318, '@ali', '1', 'done', null, '5200', null, '10.30——900（10people+50share earning）'],
  ]);
  const gen = await deals.importDeals(DB, { fileName: 'IN.xlsx', buffer: inFile, market: 'IN', generated: true });
  await deals.importDeals(DB, { fileName: 'PK.xlsx', buffer: pkFile, market: 'PK' });
  let list = await deals.listDeals(DB);
  assert.equal(list.deals.find(d => d.name === '@rahul').currency, 'INR');
  assert.equal(list.deals.find(d => d.name === '@ali').currency, 'PKR');

  const realIn = xlsxFromRows([
    ['make deal date', 'name', 'APP ID', 'status', 'link', 'pre pay-money', 'exposure', 'Effective payment date and amount'],
    [46318, '@priya', '2', 'done', null, '3000', null, '10.30——500（4people+20share earning）'],
  ]);
  const r = await deals.importDeals(DB, { fileName: 'IN real.xlsx', buffer: realIn, market: 'IN' });
  assert.deepEqual(r.replaced, [gen.import_id]);
  list = await deals.listDeals(DB);
  assert.deepEqual(list.deals.map(d => d.name).sort(), ['@ali', '@priya']); // PK untouched
});

test('linkDeals: links deals to creators found after the import', async () => {
  await exec("INSERT INTO channels (id, url, name, created_at) VALUES ('res-2', 'https://www.youtube.com/@priya', 'Priya', '2026-12-01T00:00:00Z')");
  assert.equal(await deals.linkDeals(DB), 1);
  const list = await deals.listDeals(DB);
  assert.equal(list.deals.find(d => d.name === '@priya').channel_id, 'res-2');
});

test('excluded deals: stored with excluded = 1, yet every figure equals the old rule that dropped them', async () => {
  const { summarize, byPriority } = await import('../../client/src/utils/dealStats.js');
  const settings = { rates: { PKR: 41, INR: 12, BDT: 17 }, cny_rate: 41, target_cny: 20 };
  const opts = { fileName: 'x.xlsx', monthFix: { 6: 10, 7: 11 }, rate: 41, estimate: true, today: '2026-12-03' };
  const seed = async (db) => db.exec("INSERT INTO channels (id, url, name, created_at) VALUES ('res-1', 'https://www.youtube.com/@demoearner', 'Demo Earner', '2026-12-01T00:00:00Z')");

  // Now: the rule keeps the expensive deal, marked excluded.
  const now = openDb(':memory:');
  await seed(now);
  await deals.importDeals(now, { ...opts, buffer: FILE, dropOverCny: 10 });
  const ex = await now.queryOne('SELECT name, excluded, excluded_reason FROM deals WHERE excluded = 1');
  assert.deepEqual({ ...ex }, { name: '@demoearner', excluded: 1, excluded_reason: 'over_cost_per_user:10' });

  // Before: the same deal never reached the database (here: the row is not in the file).
  const before = openDb(':memory:');
  await seed(before);
  const rowsWithout = [
    ['make deal date', 'name', 'APP ID', 'Whether to make the payment for the cooperation fee', 'Video link or TG channel link', 'pre pay-money(pkr)', 'Exposure/7days and first time', 'Effective payment date and amount'],
    [46318, '@demoguide42', '1', 'done', 'https://youtu.be/y', '2600', null, '6.30——360（3people+30.5share earning）\n7.6——3700（26people+260.5share earning）'],
    [46328, '@newguy', '2', 'Done', null, null, null, null],
  ];
  await deals.importDeals(before, { ...opts, buffer: xlsxFromRows(rowsWithout, 'KOC') });

  // source_row is left out: removing the row from the file renumbers the rows after it.
  const strip = ({ id, import_id, created_at, source_row, excluded, excluded_reason, tier_at_signing, priority_source_at_signing, payments, ...d }) =>
    ({ ...d, payments: payments.map(({ id: _i, deal_id: _d, ...p }) => p) });
  const a = (await deals.listDeals(now)).deals.map(strip);
  const b = (await deals.listDeals(before)).deals.map(strip);
  assert.deepEqual(a, b, 'listDeals: the same deals, field for field');

  // The ROI page's own totals (client code), all deals and settled only.
  const settled = (list) => list.filter(d => !d.estimated && d.payments.length);
  assert.deepEqual(summarize(a, settings), summarize(b, settings));
  assert.deepEqual(summarize(settled(a), settings), summarize(settled(b), settings));
  assert.deepEqual(byPriority(a, settings), byPriority(b, settings));
  now.close();
  before.close();
});
