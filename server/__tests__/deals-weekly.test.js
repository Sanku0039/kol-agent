/**
 * The ROI flow the agent runs: a deal entered by hand (prepay + APP ID), the
 * app backend's weekly export merged in by APP ID, cost per user recomputed.
 * Pure parsing first, then against a fresh, fully-migrated SQLite file.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { openDb } = require('../db');
const deals = require('../deals');
const di = require('../deal-import');
const { xlsxFromRows } = require('./xlsx-fixture');

const DB = openDb(':memory:');
const { queryOne, exec } = DB;

before(async () => {
  await exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('res-w1', 'https://www.youtube.com/@earnpk', 'Earn PK', 'PK', '2026-12-01T00:00:00Z')");
  await exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('res-w2', 'https://www.youtube.com/@paisaindia', 'Paisa India', 'IN', '2026-12-01T00:00:00Z')");
});

after(() => DB.close());

// ---------------------------------------------------------------- parsing

test('parseWeekly: finds the APP ID and weeks columns by header', () => {
  const rows = [
    { row: 1, cells: ['name', 'APP ID', 'Effective payment date and amount'] },
    { row: 2, cells: ['@a', '100001', '11.7——2310（12people+245share earning）'] },
    { row: 3, cells: ['@b', '', '11.7——100（1people+2share earning）'] },
    { row: 4, cells: ['@c', '7', null] },
  ];
  const p = di.parseWeekly(rows);
  assert.deepEqual(p.columns, { app_id: 1, weeks: 2 });
  assert.deepEqual(p.rows.map(r => r.app_id), ['100001']);
  const q = di.parseWeekly([{ row: 1, cells: ['APP ID', 'weekly'] }, { row: 2, cells: ['AbC-9.0', '11.7——1（1people+1share earning）'] }]);
  assert.equal(q.rows[0].app_id, 'abc-9');
  assert.equal(q.rows[0].shown, 'AbC-9');
  // Trailing zeros of a real ID are kept; only an Excel ".0" goes.
  const z = di.parseWeekly([{ row: 1, cells: ['APP ID', 'weekly'] }, { row: 2, cells: ['12300', '11.7——1（1people+1share earning）'] }]);
  assert.equal(z.rows[0].app_id, '12300');
  assert.equal(z.rows[0].shown, '12300');
  assert.equal(p.no_app_id, 1);
});

test('parseWeekly: weeks column found by its content when the header is unknown', () => {
  const rows = [
    { row: 1, cells: ['appid', 'note', 'data'] },
    { row: 2, cells: ['12345.0', 'hello', '11.7——2310（12people+245share earning）'] },
  ];
  const p = di.parseWeekly(rows);
  assert.equal(p.columns.weeks, 2);
  assert.equal(p.rows[0].app_id, '12345');
});

test('mergeWeeks: same week overwritten, new weeks added, estimates dropped', () => {
  const existing = [
    { pay_date: '2026-11-07', amount_pkr: 2000, users_cumulative: 10, round: 1 },
    { pay_date: '2026-11-14', amount_pkr: 999, users_cumulative: 50, round: 1, estimated: true },
  ];
  const incoming = [
    { pay_date: '2026-11-07', amount_pkr: 2310, users_cumulative: 12, round: 1 },
    { pay_date: '2026-11-14', amount_pkr: 950, users_cumulative: 17, round: 1 },
  ];
  const m = di.mergeWeeks(existing, incoming);
  assert.equal(m.added, 1);
  assert.equal(m.updated, 1);
  assert.deepEqual(m.list.map(p => [p.seq, p.amount_pkr, p.estimated]), [[1, 2310, false], [2, 950, false]]);
});

test('readCsv: quoted multi-line cells', () => {
  const [sheet] = deals.readCsv('APP ID,weekly\r\n100001,"11.7——2310（12people+245share earning）\n11.14——950（17people+340share earning）"\r\n');
  assert.equal(sheet.rows.length, 2);
  assert.equal(sheet.rows[1].cells[1].split('\n').length, 2);
});

// ---------------------------------------------------------------- store

const WEEK_FILE = (cell, appId = '100001') => xlsxFromRows([
  ['APP ID', 'Effective payment date and amount'],
  [appId, cell],
  ['999999', '11.7——100（1people+1share earning）'],
], 'weekly');

test('manual deal → weekly import → cost per user recomputed', async () => {
  const { id } = await deals.createDeal(DB, { channelId: 'res-w1', appId: '100001', dealDate: '2026-11-01', prepay: 5200 });
  let d = (await deals.listDeals(DB)).deals.find(x => x.id === id);
  assert.equal(d.import_id, deals.MANUAL);
  assert.equal(d.market, 'PK');
  assert.equal(d.currency, 'PKR');
  assert.equal(d.name, 'Earn PK');
  assert.equal(d.channel_id, 'res-w1');
  assert.equal(d.total_cost_pkr, 5200);
  assert.equal(d.users, 0);

  // Week 1-2 arrive.
  const file1 = WEEK_FILE('11.7——2310（12people+245share earning）\n11.14——950（17people+340.5share earning）');
  const preview = await deals.importWeekly(DB, { fileName: 'week2.xlsx', buffer: file1 });
  assert.equal(preview.matched.length, 1);
  assert.equal(preview.matched[0].added, 2);
  assert.deepEqual(preview.unmatched, ['999999']);
  // Preview writes nothing.
  d = (await deals.listDeals(DB)).deals.find(x => x.id === id);
  assert.equal(d.payments.length, 0);

  await deals.importWeekly(DB, { fileName: 'week2.xlsx', buffer: file1, apply: true });
  d = (await deals.listDeals(DB)).deals.find(x => x.id === id);
  assert.deepEqual(d.payments.map(p => p.pay_date), ['2026-11-07', '2026-11-14']);
  assert.equal(d.users, 17);
  assert.equal(d.paid_pkr, 2310 + 950);
  assert.equal(d.total_cost_pkr, 5200 + 2310 + 950);

  // The next export repeats weeks 1-2 (one corrected) and adds week 3: no double count.
  const file2 = WEEK_FILE('11.7——2310（12people+245share earning）\n11.14——1000（17people+340.5share earning）\n11.21——800（25people+400share earning）');
  const r = await deals.importWeekly(DB, { fileName: 'week3.xlsx', buffer: file2, apply: true });
  assert.equal(r.matched[0].added, 1);
  assert.equal(r.matched[0].updated, 1);
  d = (await deals.listDeals(DB)).deals.find(x => x.id === id);
  assert.equal(d.payments.length, 3);
  assert.equal(d.users, 25);
  assert.equal(d.paid_pkr, 2310 + 1000 + 800);

  // The batch is listed but cannot be undone by id.
  const imp = (await deals.listDeals(DB)).imports.find(i => i.id === r.import_id);
  assert.equal(imp.options.kind, 'weekly');
  await assert.rejects(() => deals.undoImport(DB, r.import_id), { code: 'WEEKLY_NOT_UNDOABLE' });

  // Prepay fixed by hand: total follows.
  await deals.updateDeal(DB, id, { prepay: 4000 });
  d = (await deals.listDeals(DB)).deals.find(x => x.id === id);
  assert.equal(d.total_cost_pkr, 4000 + 4110);
});

test('createDeal: APP ID required and unique; currency follows the creator\'s country', async () => {
  await assert.rejects(() => deals.createDeal(DB, { channelId: 'res-w2', appId: ' ', prepay: 1 }), { code: 'APP_ID_REQUIRED' });
  await assert.rejects(() => deals.createDeal(DB, { channelId: 'res-w2', appId: '100001.0', prepay: 1 }), { code: 'APP_ID_TAKEN' });
  await assert.rejects(() => deals.createDeal(DB, { channelId: 'res-w2', appId: 'x1', prepay: -5 }), { code: 'BAD_PREPAY' });
  const { id } = await deals.createDeal(DB, { channelId: 'res-w2', appId: 'IN-77', prepay: 1200 });
  const d = (await deals.listDeals(DB)).deals.find(x => x.id === id);
  assert.equal(d.currency, 'INR');
  assert.equal(d.market, 'IN');
  // Manual deals can be deleted.
  await deals.deleteDeal(DB, id);
  assert.equal((await deals.listDeals(DB)).deals.find(x => x.id === id), undefined);
});

test('importWeekly: APP IDs with no deal are reported, nothing is written', async () => {
  const r = await deals.importWeekly(DB, { fileName: 'w.xlsx', buffer: WEEK_FILE('11.7——1（1people+1share earning）') });
  assert.ok(r.unmatched.includes('999999'));
  await assert.rejects(() => deals.updateDeal(DB, 'nope', { prepay: 1 }), { code: 'DEAL_NOT_FOUND' });
  await assert.rejects(() => deals.createDeal(DB, { channelId: 'nope', appId: 'z', prepay: 1 }), { code: 'CREATOR_NOT_FOUND' });
});

test('importWeekly: a file without an APP ID column is refused', async () => {
  const bad = xlsxFromRows([['name', 'weeks'], ['@a', '11.7——1（1people+1share earning）']], 'x');
  await assert.rejects(() => deals.importWeekly(DB, { fileName: 'bad.xlsx', buffer: bad }), { code: 'NO_APP_ID_COLUMN' });
});
