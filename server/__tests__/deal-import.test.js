const test = require('node:test');
const assert = require('node:assert/strict');
const { zip } = require('./xlsx-fixture');
const di = require('../deal-import');
const { readXlsx } = require('../xlsx-lite');

test('readXlsx: shared strings, inline strings, numbers, gaps and entities', () => {
  const buf = zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="KOC" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>name</t></si><si><r><t>6.30——2310</t></r><r><t xml:space="preserve">（12people+245share earning）&amp;\n7.6——0</t></r></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData>'
      + '<row r="1"><c r="A1" t="s"><v>0</v></c></row>'
      + '<row r="2"><c r="A2"><v>46318</v></c><c r="C2" t="s"><v>1</v></c><c r="D2" s="3"/><c r="E2" t="inlineStr"><is><t>hi</t></is></c></row>'
      + '<row r="3"/>'
      + '</sheetData></worksheet>',
  });
  const [sheet] = readXlsx(buf);
  assert.equal(sheet.name, 'KOC');
  assert.deepEqual(sheet.rows[0], { row: 1, cells: ['name'] });
  assert.deepEqual(sheet.rows[1], { row: 2, cells: ['46318', null, '6.30——2310（12people+245share earning）&\n7.6——0', null, 'hi'] });
  assert.equal(sheet.rows.length, 2);
  assert.throws(() => readXlsx(Buffer.from('not a zip')), /Not an .xlsx/);
});

test('excelDate: serial to ISO day', () => {
  assert.equal(di.excelDate('46318'), '2026-10-23');
  assert.equal(di.excelDate('2026-11-02'), '2026-11-02');
  assert.equal(di.excelDate(null), null);
});

test('parseAmount: numbers, commission only, notes', () => {
  assert.deepEqual(di.parseAmount('15000'), { value: 15000, note: null });
  assert.deepEqual(di.parseAmount('12000（liar）'), { value: 12000, note: 'liar' });
  assert.deepEqual(di.parseAmount('only commission '), { value: 0, note: 'commission only' });
  assert.deepEqual(di.parseAmount(null), { value: null, note: null });
});

test('settlementDate: fixes the written month, keeps the deal year, clamps the day', () => {
  const fix = { 6: 10, 7: 11, 8: 11, 9: 11 };
  assert.equal(di.settlementDate(6, 30, '2026-10-23', fix), '2026-10-30');
  assert.equal(di.settlementDate(9, 1, '2026-10-23', fix), '2026-11-01');
  assert.equal(di.settlementDate(8, 31, '2026-10-23', fix), '2026-11-30'); // November has 30 days
});

test('parsePayments: every separator style, people are cumulative, text amounts count 0', () => {
  const text = [
    '6.30- 115（2people+1.5share earning）',
    '7-6——2310（12people+245share earning）',
    '7.13 ——600.5 (17people+400.25share earning)',
    '7.28 _550.5 (23people+440share earning)',
    '7.20——Ban',
    'Round 20 is the last one.',
  ].join('\n');
  const { payments, notes } = di.parsePayments(text, { dealDate: '2026-10-23', monthFix: { 6: 10, 7: 11 } });
  assert.deepEqual(payments.map(p => p.amount_pkr), [115, 2310, 600.5, 550.5, 0]);
  assert.deepEqual(payments.map(p => p.pay_date), ['2026-10-30', '2026-11-06', '2026-11-13', '2026-11-28', '2026-11-20']);
  assert.equal(payments[4].note, 'Ban');
  assert.deepEqual(notes, ['Round 20 is the last one.']);
  assert.equal(di.usersOf(payments), 23); // the last total, not 2+12+17+23
});

test('parsePayments: a divider or people dropping back starts a new round; users add up per round', () => {
  const text = '6.30——100（10people+1share earning）\n7.6——100（20people+2share earning）\n——————\n8.18——50（3people+1share earning）\n8.25——50（7people+2share earning）';
  const { payments } = di.parsePayments(text, {});
  assert.deepEqual(payments.map(p => p.round), [1, 1, 2, 2]);
  assert.equal(di.usersOf(payments), 27);
  const drop = di.parsePayments('6.30——1（41people+1share）\n7.6——1（0people+1share）\n7.13——1（2people+1share）', {}).payments;
  assert.deepEqual(drop.map(p => p.round), [1, 2, 2]);
  assert.equal(di.usersOf(drop), 43);
});

test('parsePayments: a cumulative line replaces the earlier weeks of its round', () => {
  const text = '6.30——100（10people+1share earning）\n7.6——200（20people+2share earning）\n8-12——1000（30people+3share earning）\n——\n8.18——50（6people+1share earning）';
  const { payments } = di.parsePayments(text, { cumulativeLines: ['8-12'] });
  assert.deepEqual(payments.map(p => p.counted), [false, false, true, true]);
  assert.equal(payments.filter(p => p.counted).reduce((a, p) => a + p.amount_pkr, 0), 1050);
});

const HEADER = { row: 1, cells: ['make deal date', 'name', 'APP ID', 'Whether to make the payment for the cooperation fee', 'Video link or TG channel link', 'pre pay-money(pkr)', 'Exposure/7days and first time', 'Effective payment date and amount'] };
const row = (n, cells) => ({ row: n, cells });

test('parseDeals: one deal per named row, spend and users', () => {
  const deals = di.parseDeals([
    HEADER,
    row(2, ['46318', '@demoearner', '100001', 'done', 'https://youtu.be/x', '5200', '7.16-300', '7.7——4200（16people+600share earning）\n7.13——3100.25 (27people+1050.5share earning)']),
    row(3, ['46318', null, null, null, null, null, null, null]),
    row(4, ['46318', '@demo0002', '1', 'done', 'liar', '3300', null, null]),
  ], { monthFix: { 7: 11 } });
  assert.equal(deals.length, 2);
  const [z, l] = deals;
  assert.equal(z.handle_key, 'demoearner');
  assert.equal(z.paid_pkr, 7300.25);
  assert.equal(z.users, 27);
  assert.equal(z.prepay_pkr, 5200);
  assert.equal(z.dead, false);
  assert.equal(l.dead, true);
  assert.equal(l.payments.length, 0);
});

test('estimateMissing: unsettled deals get the settled average, flagged, never past today', () => {
  const base = { market: 'PK', deal_status: 'done', notes: null, estimated: false };
  const settledDeal = (paid, users) => ({
    ...base, name: 's', deal_date: '2026-10-23', prepay_pkr: 4000, paid_pkr: paid, users, dead: false,
    payments: [1, 2, 3, 4].map(k => ({ round: 1, amount_pkr: paid / 4, users_cumulative: Math.round(users * k / 4), counted: true })),
  });
  const deals = [
    settledDeal(8000, 20),
    settledDeal(4000, 40),
    { ...base, name: 'new', deal_date: '2026-11-06', prepay_pkr: null, paid_pkr: 0, users: 0, dead: false, payments: [] },
    { ...base, name: 'liar', deal_date: '2026-11-01', prepay_pkr: 7000, paid_pkr: 0, users: 0, dead: true, payments: [] },
    { ...base, name: 'comm', deal_status: 'work on commission', deal_date: '2026-10-01', prepay_pkr: null, paid_pkr: 0, users: 0, dead: false, payments: [] },
  ];
  const { deals: out, basis } = di.estimateMissing(deals, { today: '2026-12-03' });
  assert.equal(basis.settled, 2);
  assert.equal(basis.avg_users, 30);
  assert.equal(basis.avg_prepay_pkr, 5000); // every deal with a prepay, dead ones too
  const n = out[2];
  assert.equal(n.estimated, true);
  assert.equal(n.prepay_pkr, 5000); // missing prepay: average
  assert.equal(n.payments.length, 3); // week 4 (Dec 4) is after today
  assert.ok(n.payments.every(p => p.estimated && p.pay_date <= '2026-12-03'));
  assert.equal(n.users, n.payments[2].users_cumulative);
  const l = out[3];
  assert.equal(l.users, 0); // a deal that went nowhere is not filled with averages
  assert.equal(l.payments.length, 0);
  assert.equal(l.estimated, false);
  const c = out[4];
  assert.equal(c.prepay_pkr, 0); // commission only: no prepay
  assert.equal(c.payments.length, 4);
  assert.equal(c.users, 30);
  assert.equal(out[0], deals[0]); // real deals are untouched
});

test('dealOutcome: cost per user against the CNY target', () => {
  const o = (d) => di.dealOutcome(d, { rate: 41, target: 10 });
  assert.deepEqual(o({ prepay_pkr: 2600, paid_pkr: 15400, users: 60, payments: [1] }), { total_cost_pkr: 18000, cost_per_user_pkr: 300, outcome: 'profitable' });
  assert.equal(o({ prepay_pkr: 40000, paid_pkr: 160000, users: 250, payments: [1] }).outcome, 'unprofitable');
  assert.equal(o({ prepay_pkr: 3000, paid_pkr: 0, users: 0, payments: [1] }).outcome, 'no_users');
  assert.equal(o({ prepay_pkr: 3000, paid_pkr: 0, users: 0, payments: [] }).outcome, 'pending');
  assert.equal(o({ prepay_pkr: 3000, paid_pkr: 0, users: 0, payments: [], dead: true }).outcome, 'no_users');
});

test('dropOverCostPerUser: removes deals above the CNY limit, keeps zero-user deals', () => {
  const deals = [
    { name: 'cheap', prepay_pkr: 2600, paid_pkr: 15400, users: 60 }, // ¥7.3
    { name: 'pricey', prepay_pkr: 12000, paid_pkr: 115, users: 1 }, // ¥295
    { name: 'edge', prepay_pkr: 0, paid_pkr: 2050, users: 1 }, // exactly ¥50: kept
    { name: 'none', prepay_pkr: 5000, paid_pkr: 0, users: 0 },
  ];
  const { kept, dropped } = di.dropOverCostPerUser(deals, { rate: 41, maxCny: 50 });
  assert.deepEqual(kept.map(d => d.name), ['cheap', 'edge', 'none']);
  assert.deepEqual(dropped, [{ name: 'pricey', source_row: undefined, cost_pkr: 12115, users: 1, per_user_cny: 295.49 }]);
});

test('the pay-off line is a fixed rule: ¥20 per user', () => {
  assert.equal(di.TARGET_CNY, 20);
});
