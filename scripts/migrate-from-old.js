#!/usr/bin/env node
/**
 * One-off move of the KOL Agent data out of the old app's SQLite file into
 * this app's database. Reads the old file read-only; writes a new file.
 * The data itself never goes into git (data/ and migration/ are ignored).
 *
 *   node scripts/migrate-from-old.js --old <old.db> [--out data/kol-agent.db] [--force]
 *
 * What moves (old table → new):
 *   discovery_jobs     → searches            (+ search_hits from the results)
 *   discovery_results  → channels, scores, channel_contacts, drafts
 *                        (one channel per URL; duplicates merge into the row
 *                        that got furthest in outreach)
 *   contacts           → emails              (only those tied to a channel)
 *   email_replies      → replies
 *   kol_agent_runs     → agent_runs
 *   kol_deal_imports   → import_batches (kind 'deals')
 *   kol_deals          → deals               (result_id → channel_id)
 *   kol_deal_payments  → deal_weeks
 *   youtube_quota_usage→ quota_ledger
 *   kol_database + its paste import → channels (source 'paste'); the pasted
 *                        cooperation status goes into extra_fields.deal
 *   workspace settings → settings 'outreach' and 'agent'
 *   scores' token counts and each run's draft cost → llm_ledger (backfilled,
 *                        so the AI spend chart has the history)
 *
 * Left behind: campaigns, kols / contacts of the old CRM that never went
 * through the agent, users, sessions, Apify runs. Saved Gmails: the old app
 * has none stored; emails it sent from a since-removed Gmail keep that id as
 * their sender key, so their history stays apart from the .env Gmail.
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config({ quiet: true });
const Database = require('better-sqlite3');
const { openDb } = require('../server/db');
const { costUsd } = require('../server/llm');

function args(argv) {
  const a = { out: 'data/kol-agent.db', force: false };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--old') a.old = argv[++i];
    else if (argv[i] === '--out') a.out = argv[++i];
    else if (argv[i] === '--force') a.force = true;
    else throw new Error(`Unknown option ${argv[i]}`);
  }
  if (!a.old) throw new Error('Usage: node scripts/migrate-from-old.js --old <old.db> [--out data/kol-agent.db] [--force]');
  return a;
}

/** Old rows mix SQLite "YYYY-MM-DD HH:MM:SS" (UTC) and ISO strings. */
function ts(v) {
  if (v == null || v === '') return null;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) return `${s.replace(' ', 'T')}Z`;
  return s;
}
const NOW = new Date().toISOString();
const json = (v, d = null) => { try { return v == null ? d : JSON.parse(v); } catch { return d; } };
const ytIdOf = (url) => (/youtube\.com\/channel\/(UC[\w-]{20,})/.exec(url || '') || [])[1] || null;
const STATUS_RANK = { draft: 1, scheduled: 2, sending: 2, failed: 2, sent: 3, replied: 4 };

/**
 * @param db  a new database opened with migrate: false (version 1). The old
 *            rows go in as version-1 rows; the version steps then run over
 *            them like over any older database (lineage, quota ledger,
 *            score history, exchange rates, keyword lists).
 */
function migrate(oldDb, db, log = console.log) {
  if (db.raw.pragma('user_version', { simple: true }) !== 1) throw new Error('migrate() needs a new database at version 1 (openDb(file, { migrate: false }))');
  const raw = db.raw;
  const all = (sql, p = []) => oldDb.prepare(sql).all(...p);
  const report = {};
  const count = (k, n = 1) => { report[k] = (report[k] || 0) + n; };

  const contactsById = new Map(all('SELECT c.*, k.email AS kol_email FROM contacts c LEFT JOIN kols k ON k.id = c.kol_id').map(c => [c.id, c]));
  const rank = (r) => {
    const c = r.outreach_contact_id && contactsById.get(r.outreach_contact_id);
    return (c ? STATUS_RANK[c.status] || 0 : 0) * 10 + (c?.cooperated_at ? 2 : 0) + (c?.contacted_at ? 1 : 0);
  };

  // One channel per URL: the row that got furthest wins; the others point to it.
  const results = all('SELECT * FROM discovery_results ORDER BY created_at');
  const keep = new Map(); // lower(url) → row
  for (const r of results) {
    const key = String(r.channel_url).toLowerCase();
    const cur = keep.get(key);
    if (!cur || rank(r) > rank(cur)) keep.set(key, r);
  }
  const channelOf = new Map(results.map(r => [r.id, keep.get(String(r.channel_url).toLowerCase()).id]));
  report.duplicate_results_merged = results.length - keep.size;

  const runs = all('SELECT * FROM kol_agent_runs');
  const runByJob = new Map(runs.filter(r => r.job_id).map(r => [r.job_id, r.id]));

  raw.transaction(() => {
    // ---- searches ----
    const insSearch = raw.prepare(`INSERT INTO searches (id, source, run_id, markets, keywords, status, found, new_channels, quota_used, error, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`);
    const perJob = new Map();
    for (const r of results) perJob.set(r.job_id, (perJob.get(r.job_id) || 0) + 1);
    for (const j of all('SELECT * FROM discovery_jobs')) {
      const c = json(j.search_criteria, {}) || {};
      const kw = String(c.keywords || '').split(/[,\n]/).map(s => s.trim()).filter(Boolean);
      insSearch.run(j.id, runByJob.has(j.id) ? 'agent' : 'manual', runByJob.get(j.id) || null, JSON.stringify(c.regions || []),
        JSON.stringify(kw), j.status || 'complete', j.total_found || 0, perJob.get(j.id) || 0, j.error_message || null, ts(j.created_at) || NOW, ts(j.completed_at));
      count('searches');
    }

    // ---- channels and their score / contacts / draft ----
    const insChannel = raw.prepare(`INSERT INTO channels (id, youtube_id, url, name, country, subscribers, avg_views, description, recent_titles,
        rule_score, fit_reasons, fit_flags, found_by, search_id, source, manual_email, evidence_zh, evidence_zh_status, evidence_zh_error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'youtube', ?, ?, ?, ?, ?)`);
    const insScore = raw.prepare(`INSERT INTO scores (channel_id, status, score, verdict, reasons, risks, pitch, language, model, prompt_version,
        input_tokens, output_tokens, error, scored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insContacts = raw.prepare('INSERT INTO channel_contacts (channel_id, data, primary_channel, checked_at) VALUES (?, ?, ?, ?)');
    const insDraft = raw.prepare('INSERT INTO drafts (channel_id, status, issues, whatsapp, error, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    const insHit = raw.prepare('INSERT OR IGNORE INTO search_hits (search_id, channel_id, was_new) VALUES (?, ?, ?)');
    const insLedger = raw.prepare('INSERT INTO llm_ledger (at, purpose, model, input_tokens, output_tokens, cost_usd, cached) VALUES (?, ?, ?, ?, ?, ?, 0)');
    const seen = new Set();
    for (const r of results) {
      const id = channelOf.get(r.id);
      insHit.run(r.job_id, id, seen.has(id) ? 0 : 1);
      seen.add(id);
      if (id !== r.id) continue;
      insChannel.run(id, ytIdOf(r.channel_url), r.channel_url, r.channel_name, r.country, r.subscribers, r.avg_views, r.description, r.recent_titles,
        r.relevance_score, r.fit_reasons, r.fit_flags, r.found_by, r.job_id, r.manual_email, r.evidence_zh, r.evidence_zh_status, r.evidence_zh_error, ts(r.created_at) || NOW);
      count('channels');
      if (r.llm_status) {
        insScore.run(id, r.llm_status, r.llm_score, r.llm_verdict, r.llm_reasons, r.llm_risks, r.llm_pitch, r.llm_language, r.llm_model,
          r.llm_prompt_version, r.llm_input_tokens || 0, r.llm_output_tokens || 0, r.llm_error, ts(r.created_at));
        count('scores');
        if (r.llm_input_tokens || r.llm_output_tokens) {
          insLedger.run(ts(r.created_at), 'score', r.llm_model, r.llm_input_tokens || 0, r.llm_output_tokens || 0,
            costUsd(r.llm_model, r.llm_input_tokens, r.llm_output_tokens));
          count('llm_ledger_score');
        }
      }
      if (r.contacts) {
        insContacts.run(id, r.contacts, json(r.contacts, {})?.primary?.channel || null, ts(r.contacts_at) || ts(r.created_at));
        count('channel_contacts');
      }
      if (r.draft_status) {
        insDraft.run(id, r.draft_status, r.draft_issues, r.whatsapp_draft, r.draft_error, ts(r.created_at));
        count('drafts');
      }
    }

    // ---- emails and replies ----
    const insEmail = raw.prepare(`INSERT INTO emails (id, channel_id, to_email, subject, body, status, sender_key, scheduled_at, sent_at, attempts,
        last_attempt_at, error, smtp_message_id, reply_at, reply_text, reply_analysis, contacted_at, cooperated_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const emailIds = new Set();
    for (const r of keep.values()) {
      const c = r.outreach_contact_id && contactsById.get(r.outreach_contact_id);
      if (!c) continue;
      const contactEmail = json(r.contacts, {})?.emails?.[0]?.value || json(r.contacts, {})?.emails?.[0] || null;
      const to = c.kol_email || r.manual_email || (typeof contactEmail === 'string' ? contactEmail : null);
      if (!to) { count('emails_skipped_no_address'); continue; }
      const went = ['sent', 'replied'].includes(c.status) || c.sent_at;
      insEmail.run(c.id, r.id, to, c.email_subject, c.email_body, c.status, went ? (c.mailbox_account_id || 'env') : null,
        ts(c.scheduled_send_at), ts(c.sent_at), c.send_attempts || 0, ts(c.last_send_attempt_at), c.send_error || c.bounce_reason || null,
        c.provider_message_id, ts(c.reply_at), c.reply_content, c.reply_analysis, ts(c.contacted_at), ts(c.cooperated_at), ts(c.created_at) || NOW, ts(c.created_at));
      emailIds.add(c.id);
      count('emails');
    }
    // Duplicates' own emails: the kept row already holds the furthest one.
    for (const r of results) {
      if (channelOf.get(r.id) !== r.id && r.outreach_contact_id) count('emails_dropped_duplicate_channel');
    }
    const insReply = raw.prepare(`INSERT OR IGNORE INTO replies (id, email_id, direction, from_email, to_email, subject, body, message_id, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const x of all('SELECT * FROM email_replies')) {
      if (!emailIds.has(x.contact_id)) continue;
      insReply.run(x.id, x.contact_id, x.direction || 'in', x.from_email, x.to_email, x.subject, x.body_text, x.message_id, ts(x.received_at || x.created_at));
      count('replies');
    }

    // ---- agent runs (+ their draft spend into the ledger) ----
    const insRun = raw.prepare(`INSERT INTO agent_runs (id, status, trigger_type, market, keywords, max_new, steps, search_id, error, stop_requested, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of runs) {
      insRun.run(r.id, r.status, r.trigger_type, r.market, r.keywords, r.max_new, r.steps, r.job_id, r.error, r.stop_requested || 0, ts(r.created_at) || NOW, ts(r.finished_at));
      count('agent_runs');
      const draft = (json(r.steps, []) || []).find(s => s.key === 'draft');
      const cost = Number(draft?.detail?.cost_usd) || 0;
      if (cost > 0) { insLedger.run(ts(r.created_at), 'draft', 'deepseek-chat', 0, 0, cost); count('llm_ledger_draft'); }
    }

    // ---- deals ----
    const insImport = raw.prepare(`INSERT INTO import_batches (id, kind, file_name, file_sha256, sheet, rows, estimated, options, estimate_basis, created_at)
      VALUES (?, 'deals', ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const i of all('SELECT * FROM kol_deal_imports')) {
      insImport.run(i.id, i.file_name, i.file_sha256, i.sheet, i.deals, i.estimated, i.options, i.estimate_basis, ts(i.created_at) || NOW);
      count('deal_imports');
    }
    const insDeal = raw.prepare(`INSERT INTO deals (id, import_id, source_row, market, name, handle_key, app_id, deal_date, deal_status, link, currency,
        prepay_pkr, prepay_note, exposure, paid_pkr, total_cost_pkr, users, share_earning, outcome, estimated, estimate_note, channel_id, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const d of all('SELECT * FROM kol_deals')) {
      insDeal.run(d.id, d.import_id, d.source_row, d.market, d.name, d.handle_key, d.app_id, d.deal_date, d.deal_status, d.link, d.currency || 'PKR',
        d.prepay_pkr, d.prepay_note, d.exposure, d.paid_pkr, d.total_cost_pkr, d.users, d.share_earning, d.outcome, d.estimated, d.estimate_note,
        d.result_id ? channelOf.get(d.result_id) || null : null, d.notes, ts(d.created_at) || NOW);
      count('deals');
      if (d.result_id && !channelOf.get(d.result_id)) count('deals_link_lost');
    }
    const insWeek = raw.prepare(`INSERT INTO deal_weeks (id, deal_id, seq, round, raw, pay_date, amount_pkr, counted, users_cumulative, share_earning, note, estimated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const p of all('SELECT * FROM kol_deal_payments')) {
      insWeek.run(p.id, p.deal_id, p.seq, p.round, p.raw, p.pay_date, p.amount_pkr, p.counted, p.users_cumulative, p.share_earning, p.note, p.estimated);
      count('deal_weeks');
    }

    // ---- quota ----
    const insQuota = raw.prepare('INSERT INTO quota_ledger (day, used, by_endpoint, updated_at) VALUES (?, ?, ?, ?)');
    for (const q of all('SELECT * FROM youtube_quota_usage')) {
      insQuota.run(q.day, q.used, q.by_endpoint, ts(q.updated_at) || NOW);
      count('quota_days');
    }

    // ---- pasted creators ----
    const pasteBatches = all('SELECT * FROM import_batches');
    const insBatch = raw.prepare(`INSERT INTO import_batches (id, kind, rows, options, created_at) VALUES (?, 'paste', ?, ?, ?)`);
    for (const b of pasteBatches) {
      insBatch.run(b.id, b.row_count, JSON.stringify({ mapping: json(b.mapping, {}), created: b.kols_created, updated: b.kols_updated, skipped: b.skipped }), ts(b.created_at) || NOW);
      count('paste_imports');
    }
    const pastedDeal = new Map(); // kol_database row → its imported contact
    for (const c of contactsById.values()) if (c.import_batch_id) pastedDeal.set(`${c.import_batch_id}|${String(c.kol_email || '').toLowerCase()}`, c);
    const insPaste = raw.prepare(`INSERT INTO channels (id, youtube_id, url, name, country, subscribers, avg_views, manual_email, whatsapp,
        extra_fields, import_batch_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paste', ?)`);
    const kolsByUser = new Map(all('SELECT id, username, email FROM kols').map(k => [String(k.username || '').toLowerCase(), k]));
    for (const k of all("SELECT * FROM kol_database WHERE platform = 'youtube'")) {
      const url = k.profile_url || `https://www.youtube.com/@${k.username}`;
      if (raw.prepare('SELECT 1 FROM channels WHERE LOWER(url) = LOWER(?)').get(url)) { count('paste_already_a_channel'); continue; }
      const extra = json(k.extra_fields, {}) || {};
      // The old import wrote the pasted status as a contact on the matching kol.
      const kol = kolsByUser.get(String(k.username || '').toLowerCase());
      const c = [...contactsById.values()].find(x => x.import_batch_id === k.import_batch_id && kol && x.kol_id === kol.id);
      if (c) {
        extra.deal = Object.fromEntries(Object.entries({
          channel: c.channel, stage: c.status, price_quote: c.price_quote, payment_amount: c.payment_amount || null,
          currency: c.currency, content_url: c.content_url, notes: c.notes,
        }).filter(([, v]) => v != null && v !== ''));
      }
      insPaste.run(k.id, ytIdOf(url), url, k.display_name || k.username, k.country, k.followers, k.avg_views, k.email, k.whatsapp,
        JSON.stringify(extra), k.import_batch_id, ts(k.created_at) || NOW);
      count('channels_pasted');
    }

    // ---- settings ----
    const ws = all('SELECT settings FROM workspaces WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1')[0];
    const s = json(ws?.settings, {}) || {};
    const insSetting = raw.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
    for (const key of ['outreach', 'agent']) {
      if (s[key]) { insSetting.run(key, JSON.stringify(s[key]), new Date().toISOString()); count('settings'); }
    }
  })();

  // The version steps after 1, on the rows just copied (no backup: a new file).
  report.schema = db.migrate({ backup: false }).applied;
  log(report);
  return report;
}

if (require.main === module) {
  try {
    const a = args(process.argv);
    const out = path.resolve(a.out);
    if (fs.existsSync(out)) {
      if (!a.force) throw new Error(`${out} exists; pass --force to replace it`);
      for (const f of [out, `${out}-wal`, `${out}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const oldDb = new Database(path.resolve(a.old), { readonly: true, fileMustExist: true });
    const db = openDb(out, { migrate: false });
    migrate(oldDb, db);
    oldDb.close();
    db.close();
    console.log(`Written ${out}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

module.exports = { migrate, ts };
