#!/usr/bin/env node
/**
 * Bring a KOL Agent database to the latest schema version, and show what
 * changed: rows per table before and after, plus checks that nothing a
 * page reads moved (quota per day, ROI totals, deals shown).
 *
 *   node scripts/migrate-db.js --db data/kol-agent.db
 *   node scripts/migrate-db.js --db data/kol-agent.db --copy-to data/migration-test/kol-agent.db
 *   node scripts/migrate-db.js --db data/kol-agent.db --counts     (read only: version and rows)
 *
 * --copy-to first makes a consistent copy (VACUUM INTO) and migrates the
 * copy, leaving --db untouched: run that first. Without it the file itself
 * is migrated; openDb copies it to backups/ before the first step. Stop the
 * server first so nothing writes during the migration.
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { openDb } = require('../server/db');
const { LATEST } = require('../server/migrations');

function args(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i];
    else if (a === '--copy-to') out.copyTo = argv[++i];
    else if (a === '--json') out.json = true;
    else if (a === '--counts') out.counts = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.db) throw new Error('Usage: node scripts/migrate-db.js --db <file> [--copy-to <file>] [--counts] [--json]');
  return out;
}

const tables = (raw) => raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
const has = (raw, t, c) => raw.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);

/** Rows per table, and the figures that must not move. */
function snapshot(raw) {
  const rows = {};
  for (const t of tables(raw)) rows[t] = raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  const quotaCol = has(raw, 'quota_ledger', 'units') ? 'units' : 'used';
  const quota = Object.fromEntries(raw.prepare(`SELECT day, SUM(${quotaCol}) AS u FROM quota_ledger GROUP BY day`).all().map(r => [r.day, r.u]));
  const shown = has(raw, 'deals', 'excluded') ? "WHERE excluded = 0 OR excluded_reason GLOB 'over_cost_per_user:*'" : '';
  const roi = raw.prepare(`SELECT market, estimated, COUNT(*) AS deals, ROUND(SUM(total_cost_pkr), 2) AS cost, SUM(users) AS users
    FROM deals ${shown} GROUP BY market, estimated ORDER BY market, estimated`).all();
  return { version: raw.pragma('user_version', { simple: true }), rows, quota, roi };
}

function main() {
  const a = args(process.argv);
  const src = path.resolve(a.db);
  if (!fs.existsSync(src)) throw new Error(`${src} does not exist`);
  if (a.counts) {
    // Read only: what a restored (or any) file holds. Nothing is migrated.
    const raw = new Database(src, { readonly: true, fileMustExist: true });
    const snap = snapshot(raw);
    raw.close();
    console.log(`${src}\nversion ${snap.version}`);
    for (const [t, n] of Object.entries(snap.rows)) console.log(`${t.padEnd(20)} ${String(n).padStart(7)}`);
    return;
  }
  let file = src;
  if (a.copyTo) {
    file = path.resolve(a.copyTo);
    if (fs.existsSync(file)) throw new Error(`${file} exists; remove it first`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const from = new Database(src, { readonly: true, fileMustExist: true });
    from.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    from.close();
  }

  const raw = new Database(file, { readonly: true, fileMustExist: true });
  const before = snapshot(raw);
  raw.close();

  const db = openDb(file, { log: { info: (m) => console.error(m) } });
  const res = db.migrated;
  const after = snapshot(db.raw);
  const extra = {
    channels_by_arm: db.raw.prepare('SELECT arm, COUNT(*) AS n FROM channels GROUP BY arm').all(),
    channels_with_found_keyword: db.raw.prepare('SELECT COUNT(*) AS n FROM channels WHERE found_keyword IS NOT NULL').get().n,
    search_hits_with_keyword: db.raw.prepare("SELECT COUNT(*) AS n FROM search_hits WHERE keyword <> ''").get().n,
    score_history_backfilled: db.raw.prepare('SELECT COUNT(*) AS n FROM score_history WHERE backfilled = 1').get().n,
    fx_rates: db.raw.prepare('SELECT currency, effective_date, rate FROM fx_rates ORDER BY currency').all(),
    deals_tier_at_signing: db.raw.prepare('SELECT tier_at_signing AS tier, COUNT(*) AS n FROM deals GROUP BY tier_at_signing ORDER BY tier').all(),
    deals_scored_after_signing: db.raw.prepare(`SELECT COUNT(*) AS n FROM deals d JOIN scores s ON s.channel_id = d.channel_id
      WHERE d.deal_date IS NOT NULL AND s.scored_at > d.deal_date || 'T23:59:59Z'`).get().n,
    agent_settings_markets: (() => {
      const v = db.raw.prepare("SELECT value FROM settings WHERE key = 'agent'").get();
      if (!v) return null;
      const s = JSON.parse(v.value);
      return Object.fromEntries(Object.entries(s.markets || {}).map(([m, l]) => [m, { fixed: l.fixed.length, agent: l.agent.length }]));
    })(),
  };
  db.close();

  // Restore drill: the backup opens and holds exactly what was there before.
  let backupRows = null;
  if (res?.backup) {
    const b = new Database(res.backup, { readonly: true, fileMustExist: true });
    backupRows = snapshot(b);
    b.close();
  }

  const checks = {
    version_is_latest: after.version === LATEST,
    quota_per_day_unchanged: JSON.stringify(before.quota) === JSON.stringify(after.quota),
    roi_totals_including_high_cost_unchanged: JSON.stringify(before.roi) === JSON.stringify(after.roi),
    no_table_lost_rows: Object.entries(before.rows).every(([t, n]) => t === 'quota_ledger' || (after.rows[t] ?? -1) >= n),
    // Only when something was migrated (and so backed up).
    ...(res?.applied?.length ? { backup_matches_before: !!backupRows && JSON.stringify(backupRows) === JSON.stringify(before) } : {}),
  };
  const out = { file, backup: res?.backup || null, applied: res?.applied || [], before: before.rows, after: after.rows, version: [before.version, after.version], checks, extra };
  if (a.json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`\n${file}\nversion ${before.version} → ${after.version}; applied: ${out.applied.join(', ') || '(nothing)'}`);
    if (out.backup) console.log(`backup: ${out.backup}`);
    console.log('\ntable                 before    after');
    for (const t of [...new Set([...Object.keys(before.rows), ...Object.keys(after.rows)])].sort()) {
      console.log(`${t.padEnd(20)} ${String(before.rows[t] ?? '-').padStart(7)}  ${String(after.rows[t] ?? '-').padStart(7)}`);
    }
    console.log('\nchecks:', checks);
    console.log('details:', JSON.stringify(extra, null, 1));
  }
  if (!Object.values(checks).every(Boolean)) process.exitCode = 2;
}

try {
  main();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
