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

test('legacy CPA threshold flags the expensive row and retains its costs, users and import lineage', async () => {
  for (const i of (await deals.listDeals(DB)).imports) await deals.undoImport(DB,i.id);
  const report = await deals.importDeals(DB, {fileName:'x.xlsx', buffer:FILE, monthFix:{6:10,7:11},
    dropOverCny:10,rate:41,estimate:true,today:'2026-12-03'});
  assert.equal(report.deals,3);
  assert.deepEqual(report.dropped,[]);
  assert.deepEqual(report.flagged.map(d=>d.name),['@demoearner']);
  const after = await deals.listDeals(DB);
  assert.equal(after.imports[0].options.cost_flags.deals.length,1);
  assert.equal(after.imports[0].estimate_basis.settled,2);
  assert.equal(after.deals.find(d=>d.name==='@demoearner').users,27);
  assert.equal(after.deals.length,3);
  await deals.undoImport(DB,after.imports[0].id);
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

test('restoring a legacy threshold exclusion counts its cost exactly once in ROI', async t => {
  const db=openDb(':memory:');
  t.after(()=>db.close());
  const result=await deals.importDeals(db,{fileName:'legacy.xlsx',buffer:FILE,monthFix:{6:10,7:11},rate:41,dropOverCny:10});
  await db.exec("UPDATE deals SET excluded=1,excluded_reason='over_cost_per_user:10' WHERE name='@demoearner'");
  await db.exec('UPDATE import_batches SET options=? WHERE id=?',[JSON.stringify({drop:{rate:41,deals:result.flagged}}),result.import_id]);
  db.raw.exec('ALTER TABLE placements DROP COLUMN attribution_fault');
  require('../migrations').MIGRATIONS.find(m=>m.version===21).up(db.raw);
  assert.equal((await deals.listDeals(db)).deals.length,3);
  const roi=require('../roi-analysis');
  const data=await roi.loadData(db);
  assert.equal(data.drops.flatMap(b=>b.deals).length,0);
  const m=roi.analyze(data,{now:'2027-06-01'}).markets.PK;
  assert.equal(m.sensitivity.added_deals,0);
  assert.equal(m.sensitivity.with_excluded,m.sensitivity.cost_per_user);
  // The app ID could be reused while the historical order was excluded.
  await db.exec("UPDATE deals SET app_id='100001' WHERE name='@newguy'");
  const before=(await db.queryOne('SELECT COUNT(*) n FROM deal_weeks')).n;
  const weekly=await deals.importWeekly(db,{fileName:'weekly.csv',apply:true,
    buffer:Buffer.from('APP ID,weekly\n100001,11.7——2310（12people+245share earning）')});
  assert.deepEqual(weekly.unmatched,['100001']);
  assert.equal(weekly.matched.length,0);
  assert.equal((await db.queryOne('SELECT COUNT(*) n FROM deal_weeks')).n,before);
});
