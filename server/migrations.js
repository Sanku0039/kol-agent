/**
 * Schema changes after the first version, applied in order by user_version.
 *
 * schema.js is version 1, created as-is on a new database. Each step here
 * takes a database from version N-1 to N:
 *   - runs in one transaction together with the user_version bump, so a
 *     step either lands whole or not at all;
 *   - checks before it changes (column / table already there → skip), so
 *     running it twice changes nothing;
 *   - never drops data: a rebuilt table gets every old row copied first.
 * A file database with data in it is copied to backups/ before the first
 * pending step (VACUUM INTO: a consistent copy even in WAL mode).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const hasTable = (raw, t) => !!raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const hasColumn = (raw, t, c) => raw.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
/** ALTER TABLE … ADD COLUMN unless it is there. @returns true when added */
function addColumn(raw, table, def) {
  const col = def.trim().split(/\s+/)[0];
  if (hasColumn(raw, table, col)) return false;
  raw.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`);
  return true;
}
const parse = (s, fallback) => { try { return s == null ? fallback : JSON.parse(s); } catch { return fallback; } };

// "earning app [PK]": the keyword and market a search stored in found_by.
const FOUND_BY = /^(.+) \[([A-Z]{2})\]$/;

/**
 * Version 2: where each channel came from, and the ledgers the ROI
 * feedback loop reads.
 */
function v2(raw, { now }) {
  const nowIso = now.toISOString();

  // ---- channels: first discovery (keyword, run, time) and the A/B arm ------
  const freshChannels = !hasColumn(raw, 'channels', 'arm');
  addColumn(raw, 'channels', 'found_keyword TEXT');
  addColumn(raw, 'channels', 'found_run_id TEXT');
  addColumn(raw, 'channels', 'found_at TEXT');
  addColumn(raw, 'channels', 'arm TEXT');
  const firstHit = new Map(); // channel id → { search_id, keyword, market }
  if (freshChannels) {
    raw.exec(`UPDATE channels SET arm = 'legacy', found_at = created_at,
      found_run_id = (SELECT run_id FROM searches s WHERE s.id = channels.search_id)`);
    const setKw = raw.prepare('UPDATE channels SET found_keyword = ? WHERE id = ?');
    for (const c of raw.prepare("SELECT id, found_by, search_id FROM channels WHERE found_by IS NOT NULL AND source = 'youtube'").all()) {
      const m = FOUND_BY.exec(c.found_by);
      // The old app wrote 'search' here, not the keyword: unknown.
      const keyword = m ? m[1] : c.found_by === 'search' ? null : c.found_by;
      if (!keyword) continue;
      setKw.run(keyword, c.id);
      firstHit.set(c.id, { search_id: c.search_id, keyword, market: m ? m[2] : '' });
    }
  }

  // ---- search_hits: one row per keyword hit --------------------------------
  // The primary key gains keyword + market, which SQLite cannot alter: the
  // table is rebuilt and every old row copied. An old row's keyword is known
  // only for the search that first found the channel.
  if (!hasColumn(raw, 'search_hits', 'keyword')) {
    raw.exec(`CREATE TABLE search_hits_v2 (
      search_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      keyword TEXT NOT NULL DEFAULT '',
      market TEXT NOT NULL DEFAULT '',
      was_new INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (search_id, channel_id, keyword, market)
    )`);
    const ins = raw.prepare('INSERT INTO search_hits_v2 (search_id, channel_id, keyword, market, was_new) VALUES (?, ?, ?, ?, ?)');
    for (const h of raw.prepare('SELECT search_id, channel_id, was_new FROM search_hits').all()) {
      const f = firstHit.get(h.channel_id);
      const known = f && f.search_id === h.search_id;
      ins.run(h.search_id, h.channel_id, known ? f.keyword : '', known ? f.market : '', h.was_new);
    }
    raw.exec('DROP TABLE search_hits');
    raw.exec('ALTER TABLE search_hits_v2 RENAME TO search_hits');
  }
  raw.exec('CREATE INDEX IF NOT EXISTS idx_search_hits_channel ON search_hits(channel_id)');
  raw.exec('CREATE INDEX IF NOT EXISTS idx_search_hits_keyword ON search_hits(market, keyword)');

  // ---- quota_ledger: one row per YouTube call -------------------------------
  // Was one row per day ({used, by_endpoint}). Each day becomes one row per
  // endpoint (legacy = 1), and any part of `used` not in by_endpoint one
  // 'unknown' row, so every day keeps its total.
  if (!hasColumn(raw, 'quota_ledger', 'units')) {
    // units: a positive whole number, checked by the table itself.
    raw.exec(`CREATE TABLE quota_ledger_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day TEXT NOT NULL,
      at TEXT NOT NULL,
      market TEXT,
      keyword TEXT,
      endpoint TEXT NOT NULL,
      units INTEGER NOT NULL CHECK (typeof(units) = 'integer' AND units > 0),
      run_id TEXT,
      legacy INTEGER NOT NULL DEFAULT 0
    )`);
    const ins = raw.prepare('INSERT INTO quota_ledger_v2 (day, at, endpoint, units, legacy) VALUES (?, ?, ?, ?, 1)');
    for (const d of raw.prepare('SELECT day, used, by_endpoint, updated_at FROM quota_ledger ORDER BY day').all()) {
      const at = d.updated_at || `${d.day}T00:00:00Z`;
      let counted = 0;
      for (const [ep, units] of Object.entries(parse(d.by_endpoint, {}) || {})) {
        // Only numbers are units; the old app also kept flags here ("filled": true).
        if (typeof units !== "number" || !Number.isInteger(units) || units <= 0) continue;
        const n = units;
        ins.run(d.day, at, ep, n);
        counted += n;
      }
      if ((d.used || 0) > counted) ins.run(d.day, at, 'unknown', d.used - counted);
    }
    raw.exec('DROP TABLE quota_ledger');
    raw.exec('ALTER TABLE quota_ledger_v2 RENAME TO quota_ledger');
  }
  raw.exec('CREATE INDEX IF NOT EXISTS idx_quota_ledger_day ON quota_ledger(day)');
  raw.exec('CREATE INDEX IF NOT EXISTS idx_quota_ledger_run ON quota_ledger(run_id)');

  // ---- score_history: every scoring, append-only ----------------------------
  // `scores` keeps one row per channel (the score in use). The history keeps
  // what the model saw and said each time. Scores from before have no saved
  // input: one row each with backfilled = 1.
  if (!hasTable(raw, 'score_history')) {
    raw.exec(`CREATE TABLE score_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT NOT NULL,
      prompt_version TEXT,
      model TEXT,
      status TEXT NOT NULL,
      score REAL,
      arm TEXT,
      input TEXT,
      input_hash TEXT,
      output TEXT,
      error TEXT,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      scored_at TEXT NOT NULL,
      backfilled INTEGER NOT NULL DEFAULT 0
    )`);
    const ins = raw.prepare(`INSERT INTO score_history (channel_id, prompt_version, model, status, score, output, error,
      input_tokens, output_tokens, scored_at, backfilled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`);
    for (const s of raw.prepare("SELECT * FROM scores WHERE status IN ('done', 'error') ORDER BY scored_at").all()) {
      const output = s.status === 'done'
        ? JSON.stringify({ score: s.score, verdict: s.verdict, reasons: parse(s.reasons, []), risks: parse(s.risks, []), audience_language: s.language, pitch_angle: s.pitch })
        : null;
      ins.run(s.channel_id, s.prompt_version, s.model, s.status, s.score, output, s.error, s.input_tokens || 0, s.output_tokens || 0, s.scored_at || nowIso);
    }
  }
  raw.exec('CREATE INDEX IF NOT EXISTS idx_score_history_channel ON score_history(channel_id, scored_at)');

  // ---- fx_rates: dated exchange rates ---------------------------------------
  // Until now there was one rate per currency. It becomes the rate in force
  // from 2000-01-01, so history converts exactly as it did.
  if (!hasTable(raw, 'fx_rates')) {
    raw.exec(`CREATE TABLE fx_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      currency TEXT NOT NULL,
      effective_date TEXT NOT NULL,
      rate REAL NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL
    )`);
    const { DEFAULT_RATES } = require('./deal-import');
    const roi = parse(raw.prepare("SELECT value FROM settings WHERE key = 'roi'").get()?.value, {}) || {};
    const ins = raw.prepare("INSERT INTO fx_rates (currency, effective_date, rate, note, created_at) VALUES (?, '2000-01-01', ?, 'rate in use at migration', ?)");
    for (const [cur, def] of Object.entries(DEFAULT_RATES)) {
      const set = Number(roi.rates?.[cur]);
      ins.run(cur, set > 0 ? set : def, nowIso);
    }
  }
  raw.exec('CREATE INDEX IF NOT EXISTS idx_fx_rates ON fx_rates(currency, effective_date)');

  // ---- deals: excluded rows and the tier at signing --------------------------
  addColumn(raw, 'deals', 'excluded INTEGER NOT NULL DEFAULT 0');
  addColumn(raw, 'deals', 'excluded_reason TEXT');
  const freshTier = addColumn(raw, 'deals', 'tier_at_signing TEXT');
  // Whether that tier came from the AI score or only the rule score.
  addColumn(raw, 'deals', 'priority_source_at_signing TEXT');
  if (freshTier) {
    // Not recorded before: the linked channel's tier now stands in for it.
    const { priorityOf } = require('./priority');
    const set = raw.prepare('UPDATE deals SET tier_at_signing = ?, priority_source_at_signing = ? WHERE id = ?');
    const rows = raw.prepare(`SELECT d.id, s.status AS llm_status, s.score AS llm_score, c.rule_score AS relevance_score
      FROM deals d JOIN channels c ON c.id = d.channel_id LEFT JOIN scores s ON s.channel_id = c.id`).all();
    for (const r of rows) {
      const p = priorityOf(r);
      set.run(p.priority, p.priority_source, r.id);
    }
  }

  // ---- keyword_changes: every edit to a keyword list -------------------------
  raw.exec(`CREATE TABLE IF NOT EXISTS keyword_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    market TEXT NOT NULL,
    arm TEXT NOT NULL,
    keyword TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT,
    actor TEXT NOT NULL,
    run_id TEXT,
    reverts_id INTEGER,
    created_at TEXT NOT NULL
  )`);
  raw.exec('CREATE INDEX IF NOT EXISTS idx_keyword_changes ON keyword_changes(market, created_at)');

  // ---- roi_snapshots: the weekly analysis, frozen --------------------------------
  // What roi-analysis.js computed, kept as it was for backtests and audits.
  raw.exec(`CREATE TABLE IF NOT EXISTS roi_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    trigger TEXT NOT NULL,
    params TEXT NOT NULL,
    data TEXT NOT NULL,
    data_hash TEXT NOT NULL
  )`);
  raw.exec('CREATE INDEX IF NOT EXISTS idx_roi_snapshots_at ON roi_snapshots(created_at)');

  // ---- lineage start --------------------------------------------------------------
  // Keyword-level figures count from here: before this, the keyword behind
  // a channel was mostly not recorded.
  if (!raw.prepare("SELECT 1 FROM settings WHERE key = 'lineage'").get()) {
    raw.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('lineage', ?, ?)").run(JSON.stringify({ since: nowIso }), nowIso);
  }

  // ---- agent settings: one keyword list per market -----------------------------
  // Was { market, keywords }: the list belonged to whichever market was
  // chosen. It becomes that market's fixed list; the others get defaults.
  const row = raw.prepare("SELECT value FROM settings WHERE key = 'agent'").get();
  const agent = parse(row?.value, null);
  if (agent && !agent.markets) {
    const { cleanAgentSettings, storedAgentSettings } = require('./kol-agent');
    raw.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = 'agent'")
      .run(JSON.stringify(storedAgentSettings(cleanAgentSettings(agent))), nowIso);
  }
}

/**
 * Version 3: a run's overflow is kept, and the ledger says which key paid.
 *
 *   channels.queued_at         set while a channel waits for a run to look it
 *                              up and score it (found over the run's max_new)
 *   channels.processed_run_id  the run whose contacts / score / draft steps
 *                              took the channel
 *   quota_ledger.key_id        the API key (or Google Cloud project) a call
 *                              was booked on; null for calls made before
 */
function v3(raw) {
  addColumn(raw, 'channels', 'queued_at TEXT');
  if (addColumn(raw, 'channels', 'processed_run_id TEXT')) {
    // Until now a run took every channel it kept: its own run processed it.
    raw.exec('UPDATE channels SET processed_run_id = found_run_id WHERE found_run_id IS NOT NULL');
  }
  raw.exec('CREATE INDEX IF NOT EXISTS idx_channels_queued ON channels(queued_at) WHERE queued_at IS NOT NULL');
  addColumn(raw, 'quota_ledger', 'key_id TEXT');
}

/**
 * Version 4: agent searches go through a keyword's result pages.
 *
 *   search_cursors     per (market, keyword): the page the next search of it
 *                      fetches and YouTube's token for that page. Moved on in
 *                      the same transaction that stores the page's hits
 *   quota_ledger.page  the page a search fetched (1 = first); null for calls
 *                      made before, which were all first pages
 */
function v4(raw) {
  raw.exec(`CREATE TABLE IF NOT EXISTS search_cursors (
    market TEXT NOT NULL,
    keyword TEXT NOT NULL,          -- lower-cased, spaces collapsed
    page INTEGER NOT NULL DEFAULT 1,
    page_token TEXT,
    run_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (market, keyword)
  )`);
  addColumn(raw, 'quota_ledger', 'page INTEGER');
}

/**
 * Version 5: scoring proposals (scoring-proposals.js).
 *
 *   scoring_proposals         a new scoring prompt: its text, the builder it
 *                             uses, why, its backtest, and where it is in
 *                             draft → backtested → approved | rejected →
 *                             active → rolled_back
 *   scoring_proposal_events   every change of state: from, to, who, when, note
 *   score_history.experiment_id  the experiment a scoring belonged to (its arm
 *                             is score_history.arm: control | treatment)
 */
function v5(raw) {
  raw.exec(`CREATE TABLE IF NOT EXISTS scoring_proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version TEXT NOT NULL UNIQUE,
    base_version TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT,
    system_prompt TEXT NOT NULL,
    builder TEXT NOT NULL,
    author TEXT NOT NULL,           -- agent | human
    model TEXT,
    calibration TEXT,               -- JSON: what the author read (analysis half only)
    status TEXT NOT NULL DEFAULT 'draft',
    backtest TEXT,                  -- JSON report
    backtested_at TEXT,
    control_share REAL,
    experiment_id TEXT,
    decided_by TEXT,
    decided_at TEXT,
    activated_at TEXT,
    rolled_back_at TEXT,
    created_at TEXT NOT NULL
  )`);
  raw.exec(`CREATE TABLE IF NOT EXISTS scoring_proposal_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    proposal_id INTEGER NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    actor TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL
  )`);
  raw.exec('CREATE INDEX IF NOT EXISTS idx_scoring_events_proposal ON scoring_proposal_events(proposal_id)');
  addColumn(raw, 'score_history', 'experiment_id TEXT');
}

/**
 * v6: DeepSeek's prefix cache, per LLM call. Input tokens it already had
 * cached are billed at a far lower price, so the ledger keeps them apart:
 *   llm_ledger.cache_hit_tokens   input tokens served from the prefix cache
 *   llm_ledger.cache_miss_tokens  the rest of the input tokens
 * Both NULL on earlier rows (not reported then); cost_usd is unchanged.
 */
function v6(raw) {
  addColumn(raw, 'llm_ledger', 'cache_hit_tokens INTEGER');
  addColumn(raw, 'llm_ledger', 'cache_miss_tokens INTEGER');
}

/**
 * v7: which drafts a person has reviewed.
 *   drafts.approved_at  when a person marked the draft as fine to send;
 *                       NULL = not reviewed. Cleared when it is rewritten.
 * Checked only when the outreach setting require_review_by_market is on for the market.
 */
function v7(raw) {
  addColumn(raw, 'drafts', 'approved_at TEXT');
}

// Decision evidence is separate from the mutable model score. Only explicit
// operator actions can create an approval, spending limit or commitment.
function v8(raw) {
  raw.exec(`
    CREATE TABLE creator_evidence (
      channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
      state TEXT NOT NULL, videos TEXT, attempts INTEGER NOT NULL DEFAULT 0, checked_at TEXT NOT NULL
    );
    CREATE TABLE creator_reviews (
      channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
      decision TEXT NOT NULL, fingerprint TEXT NOT NULL, note TEXT NOT NULL, at TEXT NOT NULL
    );
    CREATE TABLE creator_review_events (
      id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, market TEXT NOT NULL,
      decision TEXT NOT NULL, fingerprint TEXT NOT NULL, note TEXT NOT NULL, at TEXT NOT NULL
    );
    CREATE INDEX creator_event_market ON creator_review_events(market,decision,channel_id);
    CREATE TABLE trial_batches (
      id TEXT PRIMARY KEY, market TEXT NOT NULL, goal TEXT NOT NULL,
      cap INTEGER NOT NULL CHECK(cap > 0), limit_cost INTEGER NOT NULL CHECK(limit_cost > 0),
      opened_at TEXT NOT NULL, sealed_at TEXT, resumed_at TEXT, resume_reason TEXT
    );
    CREATE TABLE placements (
      id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id),
      market TEXT NOT NULL, tier TEXT NOT NULL, goal TEXT NOT NULL,
      batch_id TEXT REFERENCES trial_batches(id), quote INTEGER NOT NULL CHECK(quote > 0),
      snapshot TEXT NOT NULL, signed_at TEXT NOT NULL, due_at TEXT NOT NULL,
      cost INTEGER, users INTEGER, views INTEGER, settled_at TEXT, deal_id TEXT UNIQUE
    );
    CREATE UNIQUE INDEX one_open_placement ON placements(channel_id) WHERE settled_at IS NULL;
    CREATE TABLE ranking_versions (
      id INTEGER PRIMARY KEY, market TEXT NOT NULL, goal TEXT NOT NULL, tier TEXT NOT NULL,
      weights TEXT NOT NULL, evidence TEXT NOT NULL, at TEXT NOT NULL, retired_at TEXT
    );
  `);
}

function v9(raw) {
  raw.exec(`
    CREATE TABLE cost_rules (
      market TEXT NOT NULL, goal TEXT NOT NULL, unit_limit INTEGER NOT NULL CHECK(unit_limit>0),
      monthly_cap INTEGER NOT NULL CHECK(monthly_cap>0), min_creators INTEGER NOT NULL CHECK(min_creators>=2),
      updated_at TEXT NOT NULL, PRIMARY KEY(market,goal)
    );
    CREATE TABLE cost_holds (
      id INTEGER PRIMARY KEY, market TEXT NOT NULL, goal TEXT NOT NULL, scope TEXT NOT NULL,
      evidence TEXT NOT NULL, signature TEXT NOT NULL UNIQUE, at TEXT NOT NULL,
      resumed_at TEXT, reason TEXT
    );
    CREATE UNIQUE INDEX one_hold ON cost_holds(market,goal,scope) WHERE resumed_at IS NULL;
    CREATE TABLE policy_notices (
      id TEXT PRIMARY KEY, event TEXT UNIQUE NOT NULL, market TEXT, level TEXT NOT NULL,
      message TEXT NOT NULL, at TEXT NOT NULL, attempts INTEGER DEFAULT 0,
      retry_at TEXT, sent_at TEXT, error TEXT
    );
    ALTER TABLE placements ADD COLUMN feedback TEXT;
    ALTER TABLE placements ADD COLUMN accrued INTEGER;
    ALTER TABLE placements ADD COLUMN promotion TEXT;
    CREATE INDEX placements_by_market ON placements(market,goal,signed_at);
  `);
}

function v10(raw) {
  // Attributable value in CNY cents after other costs, before the creator fee.
  // Unknown is distinct from a verified loss or zero.
  addColumn(raw, 'placements', 'contribution INTEGER');
}

function v11(raw) {
  raw.exec(`CREATE TABLE creator_advancements (
    market TEXT NOT NULL, goal TEXT NOT NULL,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    at TEXT NOT NULL, evidence TEXT NOT NULL,
    PRIMARY KEY (market, goal, channel_id)
  )`);
}

function v12(raw) {
  raw.exec(`CREATE TABLE channel_observations (
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    observed_at TEXT NOT NULL, youtube_id TEXT, status TEXT NOT NULL,
    subscribers INTEGER, median_views REAL, videos TEXT NOT NULL,
    PRIMARY KEY(channel_id, observed_at)
  )`);
}

function v13(raw) {
  raw.exec(`CREATE TABLE creator_reserves (
    channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
    market TEXT, phase TEXT NOT NULL CHECK(phase IN ('held','checking','trial')),
    held_at TEXT NOT NULL, evidence TEXT NOT NULL,
    requested_at TEXT, trigger_runs TEXT, checked_at TEXT, result TEXT
  )`);
  require('./creator-reserve').backfill(raw);
}

function v14(raw) {
  raw.exec(`
    CREATE TABLE track_plans (
      market TEXT NOT NULL, goal TEXT NOT NULL, plan TEXT NOT NULL, PRIMARY KEY(market,goal)
    );
    CREATE TABLE track_events (
      id INTEGER PRIMARY KEY, market TEXT NOT NULL, goal TEXT NOT NULL, at TEXT NOT NULL,
      kind TEXT NOT NULL, details TEXT NOT NULL, run_id TEXT UNIQUE
    );
    CREATE INDEX track_history ON track_events(market,goal,kind,id);
    CREATE TABLE track_trials (
      market TEXT NOT NULL, goal TEXT NOT NULL, track TEXT NOT NULL, channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      cohort TEXT NOT NULL, at TEXT NOT NULL, arm TEXT NOT NULL, band TEXT NOT NULL,
      original REAL NOT NULL, rule_score REAL, selected INTEGER NOT NULL, cap INTEGER NOT NULL, weeks INTEGER NOT NULL,
      placement_id TEXT UNIQUE REFERENCES placements(id), PRIMARY KEY(market,goal,channel_id)
    );
  `);
}

function v15(raw) {
  raw.exec(`
    CREATE TABLE loss_rules (
      market TEXT NOT NULL, goal TEXT NOT NULL, cap INTEGER NOT NULL, buffer INTEGER NOT NULL,
      stage TEXT NOT NULL, competition TEXT NOT NULL, minimum INTEGER NOT NULL, started TEXT NOT NULL,
      PRIMARY KEY(market,goal)
    );
    CREATE TABLE loss_forecasts (
      placement_id TEXT NOT NULL REFERENCES placements(id), week INTEGER NOT NULL,
      at TEXT NOT NULL, base INTEGER NOT NULL, reserved INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(placement_id,week)
    );
    CREATE TABLE blind_cases (
      id TEXT PRIMARY KEY, cohort TEXT NOT NULL, channel_id TEXT NOT NULL REFERENCES channels(id),
      market TEXT NOT NULL, goal TEXT NOT NULL, position INTEGER NOT NULL,
      terms TEXT NOT NULL, followups INTEGER NOT NULL, weeks INTEGER NOT NULL,
      original REAL NOT NULL, tier TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(market,goal,channel_id)
    );
    CREATE TABLE negotiation_rounds (
      case_id TEXT NOT NULL REFERENCES blind_cases(id), round INTEGER NOT NULL CHECK(round IN (1,2)),
      state TEXT NOT NULL, position INTEGER NOT NULL, first_offer INTEGER, asking INTEGER, agreed INTEGER,
      followups INTEGER NOT NULL DEFAULT 0, reason TEXT, contacted_at TEXT, finished_at TEXT, operator TEXT,
      PRIMARY KEY(case_id,round)
    );
  `);
}

function v16(raw) {
  raw.exec(`ALTER TABLE replies ADD COLUMN analysis TEXT;
  CREATE TABLE decline_reviews (
    id TEXT PRIMARY KEY, email_id TEXT NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    reply_id TEXT REFERENCES replies(id) ON DELETE CASCADE,
    market TEXT NOT NULL, reason TEXT NOT NULL, decision TEXT NOT NULL,
    source TEXT NOT NULL, learned_from TEXT, learned_note TEXT, corrected_intent TEXT, received_at TEXT NOT NULL,
    reviewed_at TEXT, rationale TEXT, reusable INTEGER NOT NULL DEFAULT 0, digest_day TEXT
  );
  CREATE INDEX decline_examples ON decline_reviews(market, reason, reviewed_at);
  CREATE INDEX decline_pending ON decline_reviews(digest_day, received_at);`);
}

function v17(raw) {
  raw.exec(`CREATE TABLE outreach_delivery_history (
    id INTEGER PRIMARY KEY, email_id TEXT NOT NULL, channel_id TEXT NOT NULL,
    to_email TEXT NOT NULL, sender_key TEXT, sent_at TEXT, last_attempt_at TEXT,
    status TEXT NOT NULL, subject TEXT, body TEXT, smtp_message_id TEXT, archived_at TEXT NOT NULL,
    UNIQUE(email_id,to_email)
  );
  CREATE TABLE contact_representations (
    email TEXT NOT NULL, channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    note TEXT NOT NULL, confirmed_at TEXT NOT NULL, PRIMARY KEY(email,channel_id)
  );`);
}

function v18(raw) {
  raw.exec('ALTER TABLE agent_runs ADD COLUMN checkpoint TEXT; ALTER TABLE agent_runs ADD COLUMN recovery TEXT;');
}

function v19(raw) {
  raw.exec(`CREATE UNIQUE INDEX one_running_market ON agent_runs(market) WHERE status='running';
    CREATE TABLE stage_jobs(
      id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES agent_runs(id),market TEXT NOT NULL,stage TEXT NOT NULL,
      status TEXT NOT NULL,priority REAL NOT NULL DEFAULT 1,queued_at TEXT NOT NULL,started_at TEXT,finished_at TEXT,
      owner TEXT,lease_until TEXT,result TEXT,error TEXT,attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX ready_stage_jobs ON stage_jobs(status,priority,queued_at);
    CREATE TABLE sender_slots(sender_key TEXT PRIMARY KEY,day TEXT NOT NULL,claimed INTEGER NOT NULL,last_claim_at TEXT NOT NULL);
    CREATE TABLE llm_reservations(id TEXT PRIMARY KEY,at TEXT NOT NULL,market TEXT,run_id TEXT,usd REAL NOT NULL);
    ALTER TABLE llm_ledger ADD COLUMN market TEXT;
    ALTER TABLE llm_ledger ADD COLUMN run_id TEXT;`);
}

function v20(raw) {
  raw.exec(`CREATE TABLE quality_samples(
    id INTEGER PRIMARY KEY,placement_id TEXT NOT NULL REFERENCES placements(id),as_of TEXT NOT NULL,
    activated INTEGER NOT NULL,eligible7 INTEGER NOT NULL,retained7 INTEGER NOT NULL,
    repeat_users INTEGER NOT NULL,source TEXT NOT NULL,received_at TEXT NOT NULL
  );
  CREATE INDEX quality_sample_history ON quality_samples(placement_id,as_of,id);
  CREATE TABLE quality_rules(market TEXT PRIMARY KEY,stage TEXT NOT NULL,minimum INTEGER NOT NULL);
  CREATE TABLE quality_decisions(
    market TEXT NOT NULL,channel_id TEXT NOT NULL,tier TEXT NOT NULL,mode TEXT NOT NULL,
    factor REAL NOT NULL,cap INTEGER,evidence TEXT NOT NULL,at TEXT NOT NULL,PRIMARY KEY(market,channel_id,tier)
  );`);
}

function v21(raw) {
  raw.exec(`ALTER TABLE placements ADD COLUMN attribution_fault TEXT;
    UPDATE deals SET excluded=0 WHERE excluded=1 AND excluded_reason GLOB 'over_cost_per_user:*';`);
}

function v22(raw) {
  raw.exec(`ALTER TABLE placements ADD COLUMN recon_hold INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE placements ADD COLUMN cash_delta INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE placements ADD COLUMN settled_week TEXT;
    CREATE TABLE weekly_revisions(id INTEGER PRIMARY KEY,deal_id TEXT NOT NULL,file_hash TEXT NOT NULL,
      before_json TEXT NOT NULL,after_json TEXT NOT NULL,at TEXT NOT NULL,UNIQUE(deal_id,file_hash));
    CREATE TABLE payment_payees(placement_id TEXT PRIMARY KEY REFERENCES placements(id),payee TEXT NOT NULL);
    CREATE TABLE cash_payments(id INTEGER PRIMARY KEY,source TEXT NOT NULL,reference TEXT NOT NULL,
      market TEXT NOT NULL,goal TEXT NOT NULL,payee TEXT NOT NULL,kind TEXT NOT NULL,
      currency TEXT NOT NULL,minor INTEGER NOT NULL,cents INTEGER NOT NULL,paid TEXT NOT NULL,service TEXT,
      order_ref TEXT,state TEXT NOT NULL DEFAULT 'pending',related TEXT REFERENCES placements(id),
      reason TEXT,slot TEXT,delta INTEGER NOT NULL DEFAULT 0,suspense INTEGER NOT NULL DEFAULT 0,
      override_id TEXT REFERENCES placements(id),decision TEXT,note TEXT,reviewed_at TEXT,
      UNIQUE(source,reference));
    CREATE INDEX payments_scope ON cash_payments(market,goal);`);
}

function v23(raw) {
  raw.exec(`CREATE TABLE contact_stops(
    id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,email TEXT NOT NULL,youtube_id TEXT,url TEXT,
    scope TEXT NOT NULL,body TEXT NOT NULL,at TEXT NOT NULL);
    CREATE TABLE contact_identity_links(
    a TEXT NOT NULL REFERENCES channels(id),b TEXT NOT NULL REFERENCES channels(id),
    kind TEXT NOT NULL,evidence TEXT NOT NULL,at TEXT NOT NULL,PRIMARY KEY(a,b));
    CREATE TABLE contact_consents(
    stop_id TEXT NOT NULL REFERENCES contact_stops(id),channel_id TEXT NOT NULL,email TEXT NOT NULL,
    reply_id TEXT NOT NULL,body TEXT NOT NULL,at TEXT NOT NULL,
    PRIMARY KEY(stop_id,channel_id,email,reply_id));`);
}

const MIGRATIONS = [
  { version: 2, name: 'roi-feedback lineage and ledgers', up: v2 },
  { version: 3, name: 'channel queue and quota key', up: v3 },
  { version: 4, name: 'search page cursors', up: v4 },
  { version: 5, name: 'scoring proposals', up: v5 },
  { version: 6, name: 'llm prefix-cache tokens', up: v6 },
  { version: 7, name: 'reviewed drafts', up: v7 },
  { version: 8, name: 'creator decisions and trial budgets', up: v8 },
  { version: 9, name: 'weekly feedback and policy controls', up: v9 },
  { version: 10, name: 'settlement contribution', up: v10 },
  { version: 11, name: 'creator advancements', up: v11 },
  { version: 12, name: 'weekly channel observations', up: v12 },
  { version: 13, name: 'creator reserve', up: v13 },
  { version: 14, name: 'track strategy and trials', up: v14 },
  { version: 15, name: 'blind negotiations and loss reserves', up: v15 },
  { version: 16, name: 'daily decline reviews', up: v16 },
  { version: 17, name: 'business contact deduplication', up: v17 },
  { version: 18, name: 'agent recovery checkpoints', up: v18 },
  { version: 19, name: 'parallel market dispatch', up: v19 },
  { version: 20, name: 'acquired user quality', up: v20 },
  { version: 21, name: 'failure evidence', up: v21 },
  { version: 22, name: 'payment reconciliation', up: v22 },
  { version: 23, name: 'persistent contact preferences', up: v23 },
];
const LATEST = MIGRATIONS[MIGRATIONS.length - 1].version;

/** Copy the database next to it, under backups/, named by time and version. */
function backupDb(raw, file, { now = new Date(), version } = {}) {
  const dir = path.join(path.dirname(file), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const name = `${path.basename(file, path.extname(file))}-v${version}-${stamp}-${crypto.randomBytes(2).toString('hex')}.db`;
  const out = path.join(dir, name);
  raw.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  return out;
}

/**
 * Bring a database up to the latest version.
 * @param raw   better-sqlite3 Database at version >= 1
 * @param opts  { file, backup: boolean, migrations, now, log }
 * @returns {{ from, to, applied: string[], backup: string|null }}
 */
function runMigrations(raw, { file = ':memory:', backup = true, migrations = MIGRATIONS, now = new Date(), log = null } = {}) {
  const from = raw.pragma('user_version', { simple: true });
  const pending = migrations.filter(m => m.version > from).sort((a, b) => a.version - b.version);
  const out = { from, to: from, applied: [], backup: null };
  if (!pending.length) return out;
  if (backup && file !== ':memory:') {
    out.backup = backupDb(raw, file, { now, version: from });
    log?.info?.(`[db] backup before migrating: ${out.backup}`);
  }
  // Views name the tables being rebuilt; db.js creates them again after.
  raw.exec('DROP VIEW IF EXISTS candidates');
  for (const m of pending) {
    raw.transaction(() => {
      m.up(raw, { now });
      raw.pragma(`user_version = ${m.version}`);
    })();
    out.applied.push(`${m.version} ${m.name}`);
    out.to = m.version;
    log?.info?.(`[db] migrated to version ${m.version}: ${m.name}`);
  }
  return out;
}

module.exports = { MIGRATIONS, LATEST, runMigrations, backupDb, hasColumn, hasTable };
