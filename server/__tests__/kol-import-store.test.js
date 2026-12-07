/**
 * Paste-import against the real schema: pasted creators become channels,
 * nothing pasted is lost, and re-pasting never blanks a value.
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const imp = require('../kol-import');
const { commitImport } = require('../kol-import-store');

const db = openDb(':memory:');
after(() => db.close());

function recordsFrom(lines) {
  const { headers, rows } = imp.parseTable(lines.map(l => l.join('\t')).join('\n'));
  const mapping = imp.autoMapHeaders(headers);
  return { records: imp.buildRecords(rows, mapping, headers), mapping };
}

const HEADER = ['频道名称', '链接', '订阅数', '国家', 'WhatsApp', '邮箱', '成交价', '状态', '负责人'];

test('first import creates channels and an audit batch; deal and unmapped columns are kept', async () => {
  const { records, mapping } = recordsFrom([
    HEADER,
    ['Demo Tech', 'https://www.youtube.com/@demotech', '120K', 'Pakistan', '0300-1234567', '', 'PKR 42,000', '已付款', 'Sam'],
    ['Priya Earns', 'https://www.youtube.com/@priyaearns', '1.1M', 'India', '', 'priya@creators.test', '', '未回复', ''],
  ]);
  // One with no identity, and one that is not YouTube.
  records.push({ rowIndex: 9, kol: {}, deal: null, extra: {}, errors: ['missing_identity'], warnings: [] });
  records.push({ rowIndex: 10, kol: { platform: 'instagram', username: 'x', profile_url: 'https://instagram.com/x' }, deal: null, extra: {}, errors: [], warnings: [] });

  const stats = await commitImport(db, { records, mapping });
  assert.equal(stats.created, 2);
  assert.equal(stats.updated, 0);
  assert.equal(stats.skipped, 2);
  assert.deepEqual(stats.skipped_rows.map(r => r.errors[0]), ['missing_identity', 'not_youtube']);

  const ali = await db.queryOne("SELECT * FROM channels WHERE url = 'https://www.youtube.com/@demotech'");
  assert.equal(ali.source, 'paste');
  assert.equal(ali.arm, 'import', 'imported channels have an arm, never NULL');
  assert.equal(ali.subscribers, 120000);
  assert.equal(ali.country, 'PK');
  assert.equal(ali.whatsapp, '+923001234567');
  const extra = JSON.parse(ali.extra_fields);
  assert.equal(extra['负责人'], 'Sam');
  assert.equal(extra.deal.payment_amount, 42000);
  assert.equal(ali.import_batch_id, stats.batch_id);

  const priya = await db.queryOne("SELECT * FROM channels WHERE name = 'Priya Earns'");
  assert.equal(priya.manual_email, 'priya@creators.test', 'a pasted email is the outreach address');

  const batch = await db.queryOne('SELECT * FROM import_batches WHERE id = ?', [stats.batch_id]);
  assert.equal(batch.kind, 'paste');
  assert.equal(JSON.parse(batch.options).created, 2);
});

test('re-importing updates in place and never blanks existing values', async () => {
  const { records, mapping } = recordsFrom([
    ['频道名称', '链接', '订阅数', '状态'],
    ['Demo Tech', 'https://www.youtube.com/@DemoTech', '', '已付款'],
  ]);
  const stats = await commitImport(db, { records, mapping });
  assert.equal(stats.created, 0);
  assert.equal(stats.updated, 1, 'matched case-insensitively on the URL');
  const rows = (await db.query("SELECT * FROM channels WHERE LOWER(url) = 'https://www.youtube.com/@demotech'")).rows;
  assert.equal(rows.length, 1, 'no duplicate creator');
  assert.equal(rows[0].subscribers, 120000, 'empty pasted cell kept the old value');
  assert.equal(rows[0].whatsapp, '+923001234567');
  assert.equal(JSON.parse(rows[0].extra_fields)['负责人'], 'Sam', 'extra fields merged, not replaced');
});

test('a pasted channel the agent already found is matched by its @handle', async () => {
  await db.exec("INSERT INTO channels (id, youtube_id, url, name, created_at) VALUES ('c1', 'UC123', 'https://www.youtube.com/@demovlogs', 'Demo Vlogs', '2026-12-01')");
  const { records, mapping } = recordsFrom([
    ['Name', 'Channel URL', 'Email'],
    ['Demo Vlogs', 'https://youtube.com/@DemoVlogs/videos', 'vlogs@creators.test'],
  ]);
  const stats = await commitImport(db, { records, mapping });
  assert.equal(stats.updated, 1);
  const row = await db.queryOne("SELECT manual_email, source FROM channels WHERE id = 'c1'");
  assert.equal(row.manual_email, 'vlogs@creators.test');
  assert.equal(row.source, 'youtube', 'still the agent\'s channel');
});
