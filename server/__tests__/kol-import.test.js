const { test } = require('node:test');
const assert = require('node:assert/strict');
const imp = require('../kol-import');

test('parseTable reads a tab-separated sheet copy, including quoted multi-line cells', () => {
  const text = 'Channel\tLink\tNotes\r\nDemo Tech\thttps://www.youtube.com/@demotech\t"line one\nline two"\r\n\r\nSara\thttps://youtube.com/@sara\t\r\n';
  const { headers, rows, delimiter } = imp.parseTable(text);
  assert.equal(delimiter, '\t');
  assert.deepEqual(headers, ['Channel', 'Link', 'Notes']);
  assert.equal(rows.length, 2);
  assert.equal(rows[0][2], 'line one\nline two');
  assert.deepEqual(rows[1], ['Sara', 'https://youtube.com/@sara', '']);
});

test('parseTable falls back to CSV and pads short rows', () => {
  const { headers, rows } = imp.parseTable('name,subs,email\n"Doe, Sam",1.2M\n');
  assert.deepEqual(headers, ['name', 'subs', 'email']);
  assert.deepEqual(rows[0], ['Doe, Sam', '1.2M', '']);
});

test('parseTable on empty input returns no rows', () => {
  assert.deepEqual(imp.parseTable('   \n ').rows, []);
});

test('autoMapHeaders recognizes Chinese and English headers', () => {
  const headers = ['频道名称', 'YouTube链接', '订阅数', '国家', 'WhatsApp号码', '邮箱', '报价', '成交价', '合作状态', '是否付款', '视频链接', '备注', '负责人'];
  const m = imp.autoMapHeaders(headers);
  const byKey = Object.fromEntries(Object.entries(m).map(([i, k]) => [k, headers[i]]));
  assert.equal(byKey.display_name, '频道名称');
  assert.equal(byKey.profile_url, 'YouTube链接');
  assert.equal(byKey.followers, '订阅数');
  assert.equal(byKey.country, '国家');
  assert.equal(byKey.whatsapp, 'WhatsApp号码');
  assert.equal(byKey.email, '邮箱');
  assert.equal(byKey.price_quote, '报价');
  assert.equal(byKey.payment_amount, '成交价');
  assert.equal(byKey.deal_status, '合作状态');
  assert.equal(byKey.payment_status, '是否付款');
  assert.equal(byKey.content_url, '视频链接');
  assert.equal(byKey.notes, '备注');
  assert.equal(m[12], undefined, 'unknown header stays unmapped');
});

test('autoMapHeaders assigns each field to one column only', () => {
  const m = imp.autoMapHeaders(['Email', 'Backup email']);
  assert.equal(m[0], 'email');
  assert.equal(m[1], undefined);
});

test('parseCount handles K/M, 万, lakh and thousands separators', () => {
  assert.equal(imp.parseCount('1.2M'), 1200000);
  assert.equal(imp.parseCount('350k'), 350000);
  assert.equal(imp.parseCount('12万'), 120000);
  assert.equal(imp.parseCount('1.5 lakh'), 150000);
  assert.equal(imp.parseCount('1,234,567'), 1234567);
  assert.equal(imp.parseCount(''), null);
  assert.equal(imp.parseCount('n/a'), null);
});

test('parsePercent accepts "4.5%", "4.5" and fractions', () => {
  assert.equal(imp.parsePercent('4.5%'), 4.5);
  assert.equal(imp.parsePercent('4.5'), 4.5);
  assert.equal(imp.parsePercent('0.045'), 4.5);
});

test('parseMoney detects PKR / INR / USD', () => {
  assert.deepEqual(imp.parseMoney('PKR 50,000'), { amount: 50000, currency: 'PKR' });
  assert.deepEqual(imp.parseMoney('Rs. 30k', null, 'PK'), { amount: 30000, currency: 'PKR' });
  assert.deepEqual(imp.parseMoney('Rs 8000', null, 'IN'), { amount: 8000, currency: 'INR' });
  assert.deepEqual(imp.parseMoney('Rs 8000'), { amount: 8000, currency: null }, 'bare Rs without a country stays unknown');
  assert.deepEqual(imp.parseMoney('₹5,000'), { amount: 5000, currency: 'INR' });
  assert.deepEqual(imp.parseMoney('$200'), { amount: 200, currency: 'USD' });
  assert.deepEqual(imp.parseMoney('150', 'USD'), { amount: 150, currency: 'USD' });
  assert.equal(imp.parseMoney('free'), null);
});

test('normalizeCountry maps names in both languages', () => {
  assert.equal(imp.normalizeCountry('Pakistan'), 'PK');
  assert.equal(imp.normalizeCountry('巴基斯坦'), 'PK');
  assert.equal(imp.normalizeCountry('india'), 'IN');
  assert.equal(imp.normalizeCountry('印度'), 'IN');
  assert.equal(imp.normalizeCountry('Nepal'), 'Nepal');
});

test('normalizeWhatsApp handles local PK/IN formats and wa.me links', () => {
  assert.equal(imp.normalizeWhatsApp('0300-1234567', 'PK'), '+923001234567');
  assert.equal(imp.normalizeWhatsApp('98765 43210', 'IN'), '+919876543210');
  assert.equal(imp.normalizeWhatsApp('https://wa.me/923001234567'), '+923001234567');
  assert.equal(imp.normalizeWhatsApp('+92 300 1234567'), '+923001234567');
  assert.equal(imp.normalizeWhatsApp('0092 300 1234567'), '+923001234567');
  assert.equal(imp.normalizeWhatsApp('n/a'), null);
});

test('parseProfileUrl extracts YouTube and Instagram handles', () => {
  assert.deepEqual(imp.parseProfileUrl('https://www.youtube.com/@TechWithAli/videos'),
    { platform: 'youtube', username: 'TechWithAli', url: 'https://www.youtube.com/@TechWithAli' });
  assert.equal(imp.parseProfileUrl('youtube.com/channel/UC123abc').username, 'UC123abc');
  assert.equal(imp.parseProfileUrl('https://instagram.com/sara.reviews/').username, 'sara.reviews');
  assert.equal(imp.parseProfileUrl('not a url'), null);
});

test('normalizeDate handles ISO, DD/MM/YYYY, Chinese and Excel serial dates', () => {
  assert.equal(imp.normalizeDate('2026-03-05'), '2026-03-05');
  assert.equal(imp.normalizeDate('25/03/2026'), '2026-03-25');
  assert.equal(imp.normalizeDate('2026年3月5日'), '2026-03-05');
  assert.equal(imp.normalizeDate('46086'), '2026-03-05');
});

test('parseStage reads free-text statuses without the classic traps', () => {
  assert.equal(imp.parseStage('已发送'), 'contacted', '已发送 is not 已发布');
  assert.equal(imp.parseStage('未回复'), 'contacted', '未回复 is not replied');
  assert.equal(imp.parseStage('已回复'), 'replied');
  assert.equal(imp.parseStage('谈价中'), 'negotiating');
  assert.equal(imp.parseStage('已签约'), 'signed');
  assert.equal(imp.parseStage('视频已发布'), 'published');
  assert.equal(imp.parseStage('已付款'), 'paid');
  assert.equal(imp.parseStage('unpaid'), null);
  assert.equal(imp.parseStage('Not interested'), 'declined');
  assert.equal(imp.parseStage('拒绝'), 'declined');
  assert.equal(imp.parseStage('???'), null);
});

test('stageToWorkflow implies earlier stages and honours explicit cells', () => {
  assert.deepEqual(imp.stageToWorkflow('paid'),
    { status: 'replied', contract_status: 'signed', content_status: 'published', payment_status: 'paid' });
  assert.deepEqual(imp.stageToWorkflow('contacted'),
    { status: 'sent', contract_status: 'none', content_status: 'not_started', payment_status: 'unpaid' });
  assert.equal(imp.stageToWorkflow('declined').contract_status, 'declined');
  assert.equal(imp.stageToWorkflow('negotiating', { contractCell: '是' }).contract_status, 'signed');
  assert.equal(imp.stageToWorkflow('published', { paymentCell: '未付' }).payment_status, 'unpaid');
  assert.equal(imp.stageToWorkflow('published', { paymentCell: '待付款' }).payment_status, 'pending');
  assert.equal(imp.stageToWorkflow('signed', { contractCell: '未签' }).contract_status, 'signed', 'a "no" cell never downgrades the stage');
});

test('buildRecords produces kol + deal + extra and flags bad rows', () => {
  const { headers, rows } = imp.parseTable([
    ['频道名称', '链接', '订阅数', '国家', 'WhatsApp', '报价', '成交价', '状态', '视频链接', '负责人'].join('\t'),
    ['Demo Tech', 'https://www.youtube.com/@demotech', '120K', '巴基斯坦', '0300-1234567', 'PKR 60,000', 'PKR 42,000', '已付款', 'https://youtu.be/abc', 'Sam'].join('\t'),
    ['', '', '50k', 'India', '', '', '', '', '', ''].join('\t'),
    ['Priya Earns', 'https://www.youtube.com/@priyaearns', '1.1M', 'India', '', '', '', '未回复', '', ''].join('\t'),
  ].join('\n'));
  const mapping = imp.autoMapHeaders(headers);
  const recs = imp.buildRecords(rows, mapping, headers);

  const [ali, empty, priya] = recs;
  assert.deepEqual(ali.errors, []);
  assert.equal(ali.kol.platform, 'youtube');
  assert.equal(ali.kol.username, 'demotech');
  assert.equal(ali.kol.followers, 120000);
  assert.equal(ali.kol.country, 'PK');
  assert.equal(ali.kol.whatsapp, '+923001234567');
  assert.equal(ali.deal.payment_amount, 42000);
  assert.equal(ali.deal.currency, 'PKR');
  assert.equal(ali.deal.payment_status, 'paid');
  assert.equal(ali.deal.contract_status, 'signed');
  assert.equal(ali.deal.content_status, 'published');
  assert.equal(ali.deal.channel, 'whatsapp');
  assert.deepEqual(ali.extra, { '负责人': 'Sam' }, 'unmapped columns are kept, not dropped');

  assert.deepEqual(empty.errors, ['missing_identity']);

  assert.equal(priya.deal.status, 'sent');
  assert.equal(priya.deal.contract_status, 'none');

  const s = imp.summarize(recs);
  assert.equal(s.valid, 2);
  assert.equal(s.invalid, 1);
  assert.equal(s.withDeal, 2);
  assert.deepEqual(s.byCountry, { PK: 1, IN: 1 });
});

test('buildRecords: a row with only KOL columns has no deal', () => {
  const headers = ['Name', 'Subscribers'];
  const recs = imp.buildRecords([['Demo Vlogs', '80k']], imp.autoMapHeaders(headers), headers);
  assert.equal(recs[0].deal, null);
  assert.equal(recs[0].kol.username, 'Demo Vlogs');
});
