/**
 * The whole database: one SQLite file, one table per thing the agent keeps.
 *
 *   channels          every YouTube channel the agent has seen (one row each)
 *   searches          one YouTube search (manual or by an agent run) + its hits
 *   channel_contacts  emails / WhatsApp / Telegram found in public channel text
 *   scores            the LLM fit review → P1 / P2 / P3
 *   drafts            AI draft generation per channel (status, checks, WhatsApp text)
 *   emails            the first email to a channel: draft → queue → sent → replied,
 *                     plus the stages the operator ticks by hand
 *   replies           inbound mail and bounces read over IMAP
 *   mailboxes         sending Gmails (app password encrypted)
 *   deals / deal_weeks  creator deals and their weekly settlements (ROI)
 *   import_batches    every import (work log, weekly export, pasted sheet)
 *   agent_runs        one row per KOL Agent run with its step log
 *   quota_ledger      YouTube quota used per Pacific-time day
 *   llm_ledger        every LLM call: tokens and cost
 *   llm_cache         cached LLM answers for identical prompts
 *   settings          key → JSON value
 *
 * This is version 1, created as-is on a new database. Every change after
 * it is a step in migrations.js (channel lineage, per-call quota ledger,
 * score history, dated exchange rates, keyword changes), applied in order
 * on open, so new and old databases end up the same.
 *
 * Money in deals is stored in the deal's own currency (PKR / INR / BDT). The
 * columns keep the `_pkr` suffix the import parser uses; `currency` says which.
 */

// The version this file creates; migrations.js goes on from here.
const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS searches (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'manual',
  run_id TEXT,
  markets TEXT,
  keywords TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  found INTEGER DEFAULT 0,
  new_channels INTEGER DEFAULT 0,
  dropped_outside_market INTEGER DEFAULT 0,
  quota_used INTEGER DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  youtube_id TEXT UNIQUE,
  url TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  country TEXT,
  subscribers INTEGER,
  avg_views INTEGER,
  video_count INTEGER,
  description TEXT,
  recent_titles TEXT,
  rule_score INTEGER,
  fit_reasons TEXT,
  fit_flags TEXT,
  found_by TEXT,
  search_id TEXT,
  source TEXT NOT NULL DEFAULT 'youtube',
  manual_email TEXT,
  whatsapp TEXT,
  extra_fields TEXT,
  import_batch_id TEXT,
  evidence_zh TEXT,
  evidence_zh_status TEXT,
  evidence_zh_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_channels_country ON channels(country);

CREATE TABLE IF NOT EXISTS search_hits (
  search_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  was_new INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (search_id, channel_id)
);

CREATE TABLE IF NOT EXISTS channel_contacts (
  channel_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  primary_channel TEXT,
  checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scores (
  channel_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  score REAL,
  verdict TEXT,
  reasons TEXT,
  risks TEXT,
  pitch TEXT,
  language TEXT,
  model TEXT,
  prompt_version TEXT,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  error TEXT,
  scored_at TEXT
);

CREATE TABLE IF NOT EXISTS drafts (
  channel_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  issues TEXT,
  whatsapp TEXT,
  model TEXT,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  error TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS emails (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL UNIQUE,
  to_email TEXT NOT NULL,
  subject TEXT,
  body TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  sender_key TEXT,
  scheduled_at TEXT,
  sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  error TEXT,
  smtp_message_id TEXT,
  reply_at TEXT,
  reply_text TEXT,
  reply_analysis TEXT,
  contacted_at TEXT,
  cooperated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_emails_status ON emails(status, scheduled_at);

CREATE TABLE IF NOT EXISTS replies (
  id TEXT PRIMARY KEY,
  email_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  from_email TEXT,
  to_email TEXT,
  subject TEXT,
  body TEXT,
  message_id TEXT,
  received_at TEXT,
  UNIQUE (message_id, email_id)
);
CREATE INDEX IF NOT EXISTS idx_replies_email ON replies(email_id);

CREATE TABLE IF NOT EXISTS mailboxes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  from_name TEXT,
  credentials TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  last_error TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  file_name TEXT,
  file_sha256 TEXT,
  sheet TEXT,
  rows INTEGER DEFAULT 0,
  estimated INTEGER DEFAULT 0,
  options TEXT,
  estimate_basis TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deals (
  id TEXT PRIMARY KEY,
  import_id TEXT NOT NULL,
  source_row INTEGER,
  market TEXT,
  name TEXT NOT NULL,
  handle_key TEXT,
  app_id TEXT,
  deal_date TEXT,
  deal_status TEXT,
  link TEXT,
  currency TEXT NOT NULL DEFAULT 'PKR',
  prepay_pkr REAL,
  prepay_note TEXT,
  exposure TEXT,
  paid_pkr REAL DEFAULT 0,
  total_cost_pkr REAL DEFAULT 0,
  users INTEGER DEFAULT 0,
  share_earning REAL,
  outcome TEXT,
  estimated INTEGER DEFAULT 0,
  estimate_note TEXT,
  channel_id TEXT,
  notes TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deals_import ON deals(import_id);

CREATE TABLE IF NOT EXISTS deal_weeks (
  id TEXT PRIMARY KEY,
  deal_id TEXT NOT NULL,
  seq INTEGER,
  round INTEGER DEFAULT 1,
  raw TEXT,
  pay_date TEXT,
  amount_pkr REAL DEFAULT 0,
  counted INTEGER DEFAULT 1,
  users_cumulative INTEGER,
  share_earning REAL,
  note TEXT,
  estimated INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_deal_weeks_deal ON deal_weeks(deal_id);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  trigger_type TEXT,
  market TEXT,
  keywords TEXT,
  max_new INTEGER,
  steps TEXT,
  search_id TEXT,
  error TEXT,
  stop_requested INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS quota_ledger (
  day TEXT PRIMARY KEY,
  used INTEGER NOT NULL DEFAULT 0,
  by_endpoint TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS llm_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  purpose TEXT,
  model TEXT,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cost_usd REAL DEFAULT 0,
  cached INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_llm_ledger_at ON llm_ledger(at);

CREATE TABLE IF NOT EXISTS llm_cache (
  key TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  created_at TEXT NOT NULL
);
`;

/**
 * One row per channel with its contacts, score, draft and email, under the
 * field names the scoring / outreach modules read (channel_name,
 * relevance_score, llm_score, …). Rebuilt on every start so it always
 * matches this file.
 */
const VIEWS = `
DROP VIEW IF EXISTS candidates;
CREATE VIEW candidates AS
SELECT
  c.id, c.youtube_id, c.url AS channel_url, c.name AS channel_name, c.country, c.subscribers, c.avg_views,
  c.video_count, c.description, c.recent_titles, c.rule_score AS relevance_score, c.fit_reasons, c.fit_flags,
  c.found_by, c.search_id, c.source, c.manual_email, c.whatsapp AS imported_whatsapp, c.created_at,
  c.evidence_zh, c.evidence_zh_status, c.evidence_zh_error,
  s.status AS llm_status, s.score AS llm_score, s.verdict AS llm_verdict, s.reasons AS llm_reasons,
  s.risks AS llm_risks, s.pitch AS llm_pitch, s.language AS llm_language, s.model AS llm_model,
  s.prompt_version AS llm_prompt_version, s.input_tokens AS llm_input_tokens, s.output_tokens AS llm_output_tokens,
  s.error AS llm_error,
  cc.data AS contacts, cc.primary_channel, cc.checked_at AS contacts_at,
  d.status AS draft_status, d.issues AS draft_issues, d.whatsapp AS whatsapp_draft, d.error AS draft_error, d.approved_at AS draft_approved_at,
  e.id AS email_id, e.to_email, e.status AS email_status
FROM channels c
LEFT JOIN scores s ON s.channel_id = c.id
LEFT JOIN channel_contacts cc ON cc.channel_id = c.id
LEFT JOIN drafts d ON d.channel_id = c.id
LEFT JOIN emails e ON e.channel_id = c.id;
`;

module.exports = { SCHEMA, VIEWS, SCHEMA_VERSION };
