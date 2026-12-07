const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('./helpers');
const { xlsxFromRows } = require('../xlsx-write');
const deals = require('../deals');

let t;
before(async () => {
  t = await startTestApp();
  const at = '2026-11-01T00:00:00Z';
  await t.deps.db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('ch-pk', 'https://www.youtube.com/@earnpk', 'Earn PK', 'PK', ?)", [at]);
  await t.deps.db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('ch-bd', 'https://www.youtube.com/@takabd', 'Taka BD', 'BD', ?)", [at]);
  await t.deps.db.exec("INSERT INTO scores (channel_id, status, score) VALUES ('ch-pk', 'done', 81)");
});
after(async () => { await t.close(); });

const csv = (rows) => Buffer.from(rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n')).toString('base64');

test('settings: default rates, rates can change, the ¥20 line cannot', async () => {
  const g = await t.call('GET', '/deals');
  assert.deepEqual(g.body.settings.rates, { PKR: 41, INR: 12, BDT: 17 });
  assert.equal(g.body.settings.target_cny, 20);
  const bad = await t.call('PUT', '/deals/settings', { target_cny: 30 });
  assert.equal(bad.body.code, 'TARGET_FIXED');
  const ok = await t.call('PUT', '/deals/settings', { rates: { BDT: 16 } });
  assert.equal(ok.body.rates.BDT, 16);
  assert.equal(ok.body.target_cny, 20);
  assert.equal((await t.call('PUT', '/deals/settings', { rates: { USD: 7 } })).body.code, 'BAD_RATE');
});

test('a deal entered by hand, then weekly data: preview first, apply, the same week again overwrites', async () => {
  const c = await t.call('POST', '/deals', { channel_id: 'ch-pk', app_id: 'A100', deal_date: '2026-11-01', prepay: 5000 });
  assert.equal(c.status, 200);
  const bd = await t.call('POST', '/deals', { channel_id: 'ch-bd', app_id: 'B200', prepay: 1700 });
  assert.equal(bd.status, 200);
  assert.equal((await t.call('POST', '/deals', { channel_id: 'ch-bd', app_id: 'a100' })).body.code, 'APP_ID_TAKEN');

  const week1 = csv([
    ['APP ID', 'Effective payment date and amount'],
    ['A100', '11.7——4100（20people+100share earning）'],
    ['Z999', '11.7——1（1people+1share earning）'],
  ]);
  const preview = await t.call('POST', '/deals/weekly', { file_name: 'week1.csv', data: week1 });
  assert.equal(preview.body.matched.length, 1);
  assert.deepEqual(preview.body.unmatched, ['Z999']);
  assert.equal(preview.body.import_id, undefined, 'preview writes nothing');
  let d = (await t.call('GET', '/deals')).body.deals.find(x => x.app_id === 'A100');
  assert.equal(d.users, 0);

  await t.call('POST', '/deals/weekly', { file_name: 'week1.csv', data: week1, apply: true });
  d = (await t.call('GET', '/deals')).body.deals.find(x => x.app_id === 'A100');
  assert.equal(d.users, 20);
  assert.equal(d.total_cost_pkr, 9100);
  assert.equal(d.matched_priority, 'P1');
  assert.equal(d.currency, 'PKR');

  const again = csv([['APP ID', 'weekly'], ['A100', '11.7——4100（20people+100share earning）\n11.14——2000（30people+50share earning）']]);
  await t.call('POST', '/deals/weekly', { file_name: 'week2.csv', data: again, apply: true });
  d = (await t.call('GET', '/deals')).body.deals.find(x => x.app_id === 'A100');
  assert.equal(d.payments.length, 2, 'week 11.7 overwritten, not added twice');
  assert.equal(d.users, 30);
  assert.equal(d.total_cost_pkr, 11100);

  const bdDeal = (await t.call('GET', '/deals')).body.deals.find(x => x.app_id === 'B200');
  assert.equal(bdDeal.currency, 'BDT');
  const weekly = (await t.call('GET', '/deals')).body.imports.find(i => i.options.kind === 'weekly');
  assert.equal((await t.call('DELETE', `/deals/imports/${weekly.id}`)).body.code, 'WEEKLY_NOT_UNDOABLE');
});

test('history import is one batch that can be undone as a whole', async () => {
  const file = xlsxFromRows([
    ['make deal date', 'name', 'APP ID', 'status', 'link', 'pre pay-money', 'exposure', 'Effective payment date and amount'],
    [46318, '@earnpk', '777', 'done', null, '3000', null, '10.30——900（10people+50share earning）'],
  ]);
  const r = await deals.importDeals(t.deps.db, { fileName: 'log.xlsx', buffer: file, market: 'PK' });
  assert.equal(r.matched, 1, 'matched to the agent\'s channel by @handle');
  let g = (await t.call('GET', '/deals')).body;
  assert.equal(g.deals.length, 3);
  const del = await t.call('DELETE', `/deals/imports/${r.import_id}`);
  assert.equal(del.status, 200);
  g = (await t.call('GET', '/deals')).body;
  assert.equal(g.deals.length, 2);
  assert.equal((await t.call('DELETE', '/deals/imports/nope')).status, 404);
});

test('manual deals can be edited and deleted', async () => {
  const d = (await t.call('GET', '/deals')).body.deals.find(x => x.app_id === 'B200');
  assert.equal((await t.call('PUT', `/deals/${d.id}`, { prepay: 3400 })).status, 200);
  const after1 = (await t.call('GET', '/deals')).body.deals.find(x => x.id === d.id);
  assert.equal(after1.prepay_pkr, 3400);
  assert.equal((await t.call('DELETE', `/deals/${d.id}`)).status, 200);
  assert.equal((await t.call('PUT', '/deals/nope', { prepay: 1 })).status, 404);
});

test('paste import: preview maps columns, commit writes channels', async () => {
  const text = 'Channel\tLink\tSubscribers\tCountry\nDemo One\thttps://www.youtube.com/@demoone\t12K\tPakistan\n';
  const p = await t.call('POST', '/creators/import/preview', { text });
  assert.equal(p.status, 200);
  assert.equal(p.body.summary.total ?? p.body.sample.length, 1);
  const c = await t.call('POST', '/creators/import/commit', { text });
  assert.equal(c.body.created, 1);
  assert.equal((await t.call('POST', '/creators/import/preview', { text: '' })).body.code, 'EMPTY');
  const ov = await t.call('GET', '/outreach/overview');
  assert.ok(ov.body.items.some(i => i.channel_name === 'Demo One' && i.source === 'paste'));
});

test('analytics: totals, daily series, quota and LLM spend', async () => {
  await t.deps.db.exec("INSERT INTO llm_ledger (at, purpose, model, input_tokens, output_tokens, cost_usd) VALUES (?, 'score', 'deepseek-chat', 1000, 100, 0.0004)", [new Date().toISOString()]);
  const a = await t.call('GET', '/analytics?days=14');
  assert.equal(a.status, 200);
  assert.equal(a.body.days, 14);
  assert.equal(a.body.daily.length, 14);
  assert.equal(a.body.llm.total_calls, 1);
  assert.equal(a.body.llm.by_purpose[0].purpose, 'score');
  // The API allows 10,000 a day; the project's own cap (8,000 by default) is lower.
  assert.equal(a.body.quota_limit, 8000);
});
