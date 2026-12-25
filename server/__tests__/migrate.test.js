// The one-off migration from the old app's SQLite file, on a tiny made-up
// old database holding only the columns the script reads.
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { openDb } = require('../db');
const { migrate, ts } = require('../../scripts/migrate-from-old');
const { listDeals } = require('../deals');

function oldDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE workspaces (id TEXT, settings TEXT, created_at TEXT, deleted_at TEXT);
    CREATE TABLE discovery_jobs (id TEXT, search_criteria TEXT, status TEXT, total_found INTEGER, created_at TEXT, completed_at TEXT, error_message TEXT);
    CREATE TABLE discovery_results (id TEXT, job_id TEXT, channel_url TEXT, channel_name TEXT, subscribers INTEGER, relevance_score REAL, created_at TEXT,
      country TEXT, avg_views INTEGER, description TEXT, fit_reasons TEXT, fit_flags TEXT, found_by TEXT, recent_titles TEXT,
      llm_status TEXT, llm_score REAL, llm_verdict TEXT, llm_reasons TEXT, llm_risks TEXT, llm_pitch TEXT, llm_language TEXT, llm_model TEXT,
      llm_prompt_version TEXT, llm_input_tokens INTEGER, llm_output_tokens INTEGER, llm_error TEXT, evidence_zh TEXT, evidence_zh_status TEXT,
      evidence_zh_error TEXT, contacts TEXT, contacts_at TEXT, outreach_contact_id TEXT, draft_status TEXT, draft_error TEXT, draft_issues TEXT,
      whatsapp_draft TEXT, manual_email TEXT);
    CREATE TABLE kols (id TEXT, username TEXT, email TEXT);
    CREATE TABLE contacts (id TEXT, kol_id TEXT, email_subject TEXT, email_body TEXT, price_quote TEXT, status TEXT, sent_at TEXT, reply_content TEXT,
      reply_at TEXT, notes TEXT, content_url TEXT, payment_amount REAL, created_at TEXT, scheduled_send_at TEXT, bounce_reason TEXT, send_error TEXT,
      send_attempts INTEGER, last_send_attempt_at TEXT, mailbox_account_id TEXT, provider_message_id TEXT, channel TEXT, currency TEXT,
      import_batch_id TEXT, reply_analysis TEXT, contacted_at TEXT, cooperated_at TEXT);
    CREATE TABLE email_replies (id TEXT, contact_id TEXT, direction TEXT, from_email TEXT, to_email TEXT, subject TEXT, body_text TEXT,
      message_id TEXT, received_at TEXT, created_at TEXT);
    CREATE TABLE kol_agent_runs (id TEXT, status TEXT, trigger_type TEXT, market TEXT, keywords TEXT, max_new INTEGER, steps TEXT, job_id TEXT,
      error TEXT, stop_requested INTEGER, created_at TEXT, finished_at TEXT);
    CREATE TABLE kol_deal_imports (id TEXT, file_name TEXT, file_sha256 TEXT, sheet TEXT, deals INTEGER, estimated INTEGER, options TEXT,
      estimate_basis TEXT, created_at TEXT);
    CREATE TABLE kol_deals (id TEXT, import_id TEXT, source_row INTEGER, market TEXT, name TEXT, handle_key TEXT, app_id TEXT, deal_date TEXT,
      deal_status TEXT, link TEXT, prepay_pkr REAL, prepay_note TEXT, exposure TEXT, paid_pkr REAL, total_cost_pkr REAL, users INTEGER,
      share_earning REAL, outcome TEXT, estimated INTEGER, estimate_note TEXT, result_id TEXT, notes TEXT, created_at TEXT, currency TEXT);
    CREATE TABLE kol_deal_payments (id TEXT, deal_id TEXT, seq INTEGER, round INTEGER, raw TEXT, pay_date TEXT, amount_pkr REAL, counted INTEGER,
      users_cumulative INTEGER, share_earning REAL, note TEXT, estimated INTEGER);
    CREATE TABLE youtube_quota_usage (day TEXT, used INTEGER, by_endpoint TEXT, updated_at TEXT);
    CREATE TABLE import_batches (id TEXT, row_count INTEGER, kols_created INTEGER, kols_updated INTEGER, skipped INTEGER, mapping TEXT, created_at TEXT);
    CREATE TABLE kol_database (id TEXT, platform TEXT, username TEXT, display_name TEXT, profile_url TEXT, followers INTEGER, avg_views INTEGER,
      email TEXT, country TEXT, whatsapp TEXT, extra_fields TEXT, import_batch_id TEXT, created_at TEXT);
  `);
  const ins = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
  ins('workspaces', { id: 'w', settings: JSON.stringify({ outreach: { daily_cap: 30, send_markets: [] }, roi: { target_cny: 20 } }), created_at: '2026-11-01 00:00:00' });
  ins('discovery_jobs', { id: 'j1', search_criteria: JSON.stringify({ keywords: 'earning app, paise app', regions: ['PK'] }), status: 'complete', total_found: 40, created_at: '2026-11-10 08:00:00' });
  ins('discovery_jobs', { id: 'j2', search_criteria: JSON.stringify({ keywords: 'earning app', regions: ['PK'] }), status: 'complete', total_found: 30, created_at: '2026-11-12 08:00:00' });
  const result = (id, job, url, extra = {}) => ins('discovery_results', {
    id, job_id: job, channel_url: url, channel_name: `Channel ${id}`, country: 'PK', subscribers: 10000, relevance_score: 70, created_at: '2026-11-10 08:01:00',
    llm_status: 'done', llm_score: 80, llm_model: 'deepseek-chat', llm_input_tokens: 1000, llm_output_tokens: 100, contacts: JSON.stringify({ primary: { channel: 'email' } }), ...extra,
  });
  result('r1', 'j1', 'https://www.youtube.com/@one', { outreach_contact_id: 'c1', draft_status: 'done' });
  result('r2', 'j1', 'https://www.youtube.com/@two');
  // The same channel found again by the second job, and emailed again: the
  // copy that got further (replied) is kept.
  result('r3', 'j2', 'https://www.youtube.com/@ONE', { outreach_contact_id: 'c2' });
  ins('kols', { id: 'k1', username: 'one', email: 'one@creators.test' });
  ins('contacts', { id: 'c1', kol_id: 'k1', status: 'sent', sent_at: '2026-11-11 09:00:00', email_subject: 'Hi', email_body: 'Body', created_at: '2026-11-10 09:00:00' });
  ins('contacts', { id: 'c2', kol_id: 'k1', status: 'replied', sent_at: '2026-11-13 09:00:00', reply_at: '2026-11-14 09:00:00', mailbox_account_id: 'old-mb', cooperated_at: '2026-11-16T00:00:00.000Z', created_at: '2026-11-12 09:00:00' });
  ins('email_replies', { id: 'e1', contact_id: 'c2', direction: 'in', body_text: 'Yes', created_at: '2026-11-14 09:00:00' });
  ins('kol_agent_runs', { id: 'run1', status: 'done', trigger_type: 'manual', market: 'PK', keywords: '[]', max_new: 30, job_id: 'j1',
    steps: JSON.stringify([{ key: 'draft', detail: { cost_usd: 0.01 } }]), created_at: '2026-11-10 08:00:00' });
  ins('kol_deal_imports', { id: 'imp', file_name: 'log.xlsx', deals: 1, estimated: 0, options: JSON.stringify({ market: 'PK' }), created_at: '2026-11-20 00:00:00' });
  ins('kol_deals', { id: 'd1', import_id: 'imp', market: 'PK', name: '@one', app_id: '700', deal_date: '2026-11-16', prepay_pkr: 4100, paid_pkr: 4100,
    total_cost_pkr: 8200, users: 20, estimated: 0, result_id: 'r3', currency: 'PKR', created_at: '2026-11-20 00:00:00' });
  ins('kol_deal_payments', { id: 'p1', deal_id: 'd1', seq: 1, round: 1, raw: '11.23——4100（20people+10share earning）', pay_date: '2026-11-23', amount_pkr: 4100, counted: 1, users_cumulative: 20, estimated: 0 });
  ins('youtube_quota_usage', { day: '2026-11-10', used: 700, by_endpoint: '{}' });
  ins('import_batches', { id: 'b1', row_count: 1, kols_created: 1, kols_updated: 0, skipped: 0, mapping: '{}', created_at: '2026-11-20 00:00:00' });
  ins('kol_database', { id: 'kd1', platform: 'youtube', username: 'pasted', display_name: 'Pasted One', profile_url: 'https://www.youtube.com/@pasted', country: 'IN', extra_fields: '{}', import_batch_id: 'b1' });
  ins('kols', { id: 'k2', username: 'pasted', email: null });
  ins('contacts', { id: 'c3', kol_id: 'k2', status: 'replied', channel: 'whatsapp', price_quote: '5000', import_batch_id: 'b1', created_at: '2026-11-20 00:00:00' });
  return db;
}

test('migrate: channels deduped, emails / runs / deals / quota / settings carried over', async () => {
  const db = openDb(':memory:', { migrate: false });
  const report = migrate(oldDb(), db, () => {});
  assert.deepEqual(report.schema, ['2 roi-feedback lineage and ledgers', '3 channel queue and quota key', '4 search page cursors', '5 scoring proposals', '6 llm prefix-cache tokens', '7 reviewed drafts', '8 creator decisions and trial budgets', '9 weekly feedback and policy controls', '10 settlement contribution', '11 creator advancements', '12 weekly channel observations', '13 creator reserve', '14 track strategy and trials', '15 blind negotiations and loss reserves', '16 daily decline reviews', '17 business contact deduplication', '18 agent recovery checkpoints', '19 parallel market dispatch', '20 acquired user quality', '21 failure evidence', '22 payment reconciliation', '23 persistent contact preferences']);
  assert.equal(report.duplicate_results_merged, 1);
  assert.equal(report.channels, 2);
  assert.equal(report.channels_pasted, 1);

  const one = await db.queryOne("SELECT * FROM channels WHERE LOWER(url) = 'https://www.youtube.com/@one'");
  assert.equal(one.id, 'r3', 'the copy that got further wins');
  const hits = (await db.query('SELECT * FROM search_hits ORDER BY search_id')).rows;
  assert.deepEqual(hits.map(h => [h.search_id, h.channel_id, h.was_new]), [['j1', 'r3', 1], ['j1', 'r2', 1], ['j2', 'r3', 0]].sort());

  const email = await db.queryOne('SELECT * FROM emails');
  assert.equal(email.id, 'c2');
  assert.equal(email.channel_id, 'r3');
  assert.equal(email.to_email, 'one@creators.test');
  assert.equal(email.sender_key, 'old-mb', 'a removed Gmail keeps its own key, never the .env one');
  assert.equal(email.sent_at, '2026-11-13T09:00:00Z');
  assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM replies')).n, 1);

  const run = await db.queryOne('SELECT * FROM agent_runs');
  assert.equal(run.search_id, 'j1');
  assert.equal((await db.queryOne("SELECT source FROM searches WHERE id = 'j1'")).source, 'agent');

  const { deals } = await listDeals(db);
  assert.equal(deals[0].channel_id, 'r3');
  assert.equal(deals[0].payments.length, 1);
  assert.equal(deals[0].users, 20);

  assert.equal((await db.queryOne('SELECT SUM(units) AS used FROM quota_ledger')).used, 700);
  // Version-2 steps ran over the copied rows.
  assert.equal(one.arm, 'legacy');
  assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM score_history WHERE backfilled = 1')).n, 2);
  assert.equal((await db.queryOne("SELECT tier_at_signing FROM deals WHERE id = 'd1'")).tier_at_signing, 'P1');
  const ledger = (await db.query('SELECT purpose FROM llm_ledger ORDER BY purpose')).rows.map(r => r.purpose);
  assert.deepEqual(ledger, ['draft', 'score', 'score']);

  const pasted = await db.queryOne("SELECT * FROM channels WHERE source = 'paste'");
  assert.equal(JSON.parse(pasted.extra_fields).deal.stage, 'replied');
  assert.equal(JSON.parse(pasted.extra_fields).deal.channel, 'whatsapp');

  const outreach = JSON.parse((await db.queryOne("SELECT value FROM settings WHERE key = 'outreach'")).value);
  assert.deepEqual(outreach.send_markets, [], 'paused markets stay paused');
  assert.equal(await db.queryOne("SELECT value FROM settings WHERE key = 'roi'"), null, 'the ¥20 line is fixed, not migrated');
  db.close();
});

test('migrate: timestamps become ISO', () => {
  assert.equal(ts('2026-11-10 08:00:00'), '2026-11-10T08:00:00Z');
  assert.equal(ts('2026-11-10T08:00:00.000Z'), '2026-11-10T08:00:00.000Z');
  assert.equal(ts(null), null);
});
