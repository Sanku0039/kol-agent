// Version steps: a version-1 file with a little of everything is opened,
// backed up and brought to the latest version without losing a row.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { SCHEMA } = require('../schema');
const { openDb } = require('../db');
const { runMigrations, LATEST, MIGRATIONS } = require('../migrations');
const { listCandidates } = require('../channels');

function v1File() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kol-mig-'));
  const file = path.join(dir, 'kol.db');
  const raw = new Database(file);
  raw.exec(SCHEMA);
  raw.pragma('user_version = 1');
  const ins = (table, row) => raw.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
  ins('settings', { key: 'agent', value: JSON.stringify({ market: 'IN', keywords: ['earning app', 'upi app'], max_new: 20 }) });
  ins('settings', { key: 'roi', value: JSON.stringify({ rates: { PKR: 40 } }) });
  ins('searches', { id: 's1', source: 'agent', run_id: 'run1', keywords: '["earning app"]', created_at: '2026-11-01T00:00:00Z' });
  ins('searches', { id: 's2', source: 'manual', keywords: '["x"]', created_at: '2026-11-02T00:00:00Z' });
  ins('channels', { id: 'c1', url: 'u1', name: 'One', found_by: 'earning app [PK]', search_id: 's1', source: 'youtube', rule_score: 50, created_at: '2026-11-01T01:00:00Z' });
  ins('channels', { id: 'c2', url: 'u2', name: 'Two', found_by: 'search', search_id: 's1', source: 'youtube', rule_score: 30, created_at: '2026-11-01T01:00:00Z' });
  ins('channels', { id: 'c3', url: 'u3', name: 'Three', source: 'paste', created_at: '2026-11-03T00:00:00Z' });
  ins('search_hits', { search_id: 's1', channel_id: 'c1', was_new: 1 });
  ins('search_hits', { search_id: 's1', channel_id: 'c2', was_new: 1 });
  ins('search_hits', { search_id: 's2', channel_id: 'c1', was_new: 0 });
  ins('quota_ledger', { day: '2026-11-01', used: 700, by_endpoint: JSON.stringify({ search: 600, channels: 50, filled: true }), updated_at: '2026-11-01T09:00:00Z' });
  ins('quota_ledger', { day: '2026-11-02', used: 300, by_endpoint: '{}' });
  ins('scores', { channel_id: 'c1', status: 'done', score: 80, verdict: 'strong', reasons: '["a"]', prompt_version: 'offerwall-fit-v3', scored_at: '2026-11-01T02:00:00Z' });
  ins('scores', { channel_id: 'c2', status: 'error', error: 'bad json', scored_at: '2026-11-01T02:00:00Z' });
  ins('scores', { channel_id: 'c3', status: 'pending', scored_at: '2026-11-03T00:00:00Z' });
  ins('deals', { id: 'd1', import_id: 'manual', name: 'One', channel_id: 'c1', total_cost_pkr: 4100, users: 20, created_at: '2026-11-05T00:00:00Z' });
  ins('deals', { id: 'd2', import_id: 'manual', name: 'Nobody', created_at: '2026-11-05T00:00:00Z' });
  raw.close();
  return { dir, file };
}

const counts = (db, tables) => Object.fromEntries(tables.map(t => [t, db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));

test('migration 2: a version-1 file is backed up and migrated without losing rows', async () => {
  const { dir, file } = v1File();
  const db = openDb(file);
  assert.equal(db.raw.pragma('user_version', { simple: true }), LATEST);
  assert.equal(db.migrated.from, 1);
  assert.deepEqual(db.migrated.applied, ['2 roi-feedback lineage and ledgers', '3 channel queue and quota key', '4 search page cursors', '5 scoring proposals', '6 llm prefix-cache tokens', '7 reviewed drafts', '8 creator decisions and trial budgets', '9 weekly feedback and policy controls', '10 settlement contribution', '11 creator advancements', '12 weekly channel observations', '13 creator reserve', '14 track strategy and trials', '15 blind negotiations and loss reserves', '16 daily decline reviews', '17 business contact deduplication', '18 agent recovery checkpoints', '19 parallel market dispatch', '20 acquired user quality', '21 failure evidence', '22 payment reconciliation', '23 persistent contact preferences']);

  // The backup is the file as it was.
  assert.ok(fs.existsSync(db.migrated.backup));
  assert.equal(path.dirname(db.migrated.backup), path.join(dir, 'backups'));
  const old = new Database(db.migrated.backup, { readonly: true });
  assert.equal(old.pragma('user_version', { simple: true }), 1);
  assert.equal(old.prepare('SELECT SUM(used) AS n FROM quota_ledger').get().n, 1000);
  old.close();

  // Channels: first discovery and arm.
  const c = (id) => db.raw.prepare('SELECT found_keyword, found_run_id, found_at, arm FROM channels WHERE id = ?').get(id);
  assert.deepEqual({ ...c('c1') }, { found_keyword: 'earning app', found_run_id: 'run1', found_at: '2026-11-01T01:00:00Z', arm: 'legacy' });
  assert.equal(c('c2').found_keyword, null, "the old app's 'search' is not a keyword");
  assert.equal(c('c3').arm, 'legacy');

  // search_hits: same rows; the keyword only where it is known.
  const hits = db.raw.prepare('SELECT search_id, channel_id, keyword, market, was_new FROM search_hits ORDER BY search_id, channel_id').all();
  assert.deepEqual(hits.map(h => ({ ...h })), [
    { search_id: 's1', channel_id: 'c1', keyword: 'earning app', market: 'PK', was_new: 1 },
    { search_id: 's1', channel_id: 'c2', keyword: '', market: '', was_new: 1 },
    { search_id: 's2', channel_id: 'c1', keyword: '', market: '', was_new: 0 },
  ]);

  // quota: every day keeps its total, split by endpoint.
  const q = db.raw.prepare('SELECT day, endpoint, units, legacy FROM quota_ledger ORDER BY day, endpoint').all().map(r => ({ ...r }));
  assert.deepEqual(q, [
    { day: '2026-11-01', endpoint: 'channels', units: 50, legacy: 1 },
    { day: '2026-11-01', endpoint: 'search', units: 600, legacy: 1 },
    { day: '2026-11-01', endpoint: 'unknown', units: 50, legacy: 1 },
    { day: '2026-11-02', endpoint: 'unknown', units: 300, legacy: 1 },
  ]);

  // score_history: one backfilled row per finished score, scores untouched.
  const sh = db.raw.prepare('SELECT channel_id, status, score, input, backfilled FROM score_history ORDER BY channel_id').all();
  assert.deepEqual(sh.map(r => [r.channel_id, r.status, r.score, r.input, r.backfilled]), [['c1', 'done', 80, null, 1], ['c2', 'error', null, null, 1]]);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM scores').get().n, 3);

  // fx_rates: the rate in use (PKR changed to 40) from 2000-01-01.
  const fx = Object.fromEntries(db.raw.prepare('SELECT currency, rate FROM fx_rates').all().map(r => [r.currency, r.rate]));
  assert.deepEqual(fx, { PKR: 40, INR: 12, BDT: 17 });

  // deals: nothing excluded; the tier the channel has now stands in.
  const d = db.raw.prepare('SELECT id, excluded, tier_at_signing, priority_source_at_signing AS src FROM deals ORDER BY id').all().map(r => ({ ...r }));
  assert.deepEqual(d, [{ id: 'd1', excluded: 0, tier_at_signing: 'P1', src: 'ai' }, { id: 'd2', excluded: 0, tier_at_signing: null, src: null }]);

  // Keyword lineage counts from the migration; snapshots have a table.
  assert.ok(JSON.parse(db.raw.prepare("SELECT value FROM settings WHERE key = 'lineage'").get().value).since);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM roi_snapshots').get().n, 0);

  // The quota table itself refuses units that are not a positive whole number.
  for (const bad of [0, -5, 1.5, "'x'"]) {
    assert.throws(() => db.raw.exec(`INSERT INTO quota_ledger (day, at, endpoint, units) VALUES ('2026-11-03', 'x', 'search', ${bad})`), /CHECK constraint/);
  }

  // agent settings: the one list became India's fixed list; others defaults.
  const agent = JSON.parse(db.raw.prepare("SELECT value FROM settings WHERE key = 'agent'").get().value);
  assert.deepEqual(agent.markets.IN, { fixed: ['earning app', 'upi app'], agent: [] });
  assert.ok(agent.markets.PK.fixed.length > 0);
  assert.equal(agent.keywords, undefined);
  assert.equal(agent.max_new, 20);

  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM keyword_changes').get().n, 0);
  assert.equal((await listCandidates(db)).length, 3, 'the candidates view is back');

  const before = counts(db, ['channels', 'search_hits', 'quota_ledger', 'score_history', 'fx_rates', 'deals', 'settings']);
  db.close();

  // Opening again: nothing to do, no second backup, nothing changes.
  const again = openDb(file);
  assert.deepEqual(again.migrated.applied, []);
  assert.equal(again.migrated.backup, null);
  assert.equal(fs.readdirSync(path.join(dir, 'backups')).length, 1);
  assert.deepEqual(counts(again, Object.keys(before)), before);
  again.close();
});

test('migration 3: a version-2 file gains the channel queue and the quota key, rows kept', () => {
  const { file } = v1File();
  const raw = new Database(file);
  runMigrations(raw, { file, backup: false, migrations: MIGRATIONS.filter(m => m.version === 2) });
  assert.equal(raw.pragma('user_version', { simple: true }), 2);
  const before = { channels: raw.prepare('SELECT COUNT(*) AS n FROM channels').get().n, quota: raw.prepare('SELECT SUM(units) AS n FROM quota_ledger').get().n };
  raw.close();

  const db = openDb(file);
  assert.equal(db.migrated.from, 2);
  assert.deepEqual(db.migrated.applied, ['3 channel queue and quota key', '4 search page cursors', '5 scoring proposals', '6 llm prefix-cache tokens', '7 reviewed drafts', '8 creator decisions and trial budgets', '9 weekly feedback and policy controls', '10 settlement contribution', '11 creator advancements', '12 weekly channel observations', '13 creator reserve', '14 track strategy and trials', '15 blind negotiations and loss reserves', '16 daily decline reviews', '17 business contact deduplication', '18 agent recovery checkpoints', '19 parallel market dispatch', '20 acquired user quality', '21 failure evidence', '22 payment reconciliation', '23 persistent contact preferences']);
  assert.ok(db.migrated.backup, 'backed up first');
  const c = db.raw.prepare('SELECT id, queued_at, processed_run_id FROM channels ORDER BY id').all().map(r => ({ ...r }));
  assert.deepEqual(c, [
    { id: 'c1', queued_at: null, processed_run_id: 'run1' },
    { id: 'c2', queued_at: null, processed_run_id: 'run1' },
    { id: 'c3', queued_at: null, processed_run_id: null },
  ], 'nothing queued; a run processed what it found');
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM quota_ledger WHERE key_id IS NOT NULL').get().n, 0, 'old calls: key unknown');
  assert.deepEqual({ channels: db.raw.prepare('SELECT COUNT(*) AS n FROM channels').get().n, quota: db.raw.prepare('SELECT SUM(units) AS n FROM quota_ledger').get().n }, before);
  db.close();
});

test('migration 4: a version-3 file gains the page cursors and the ledger page, rows kept', () => {
  const { file } = v1File();
  const raw = new Database(file);
  runMigrations(raw, { file, backup: false, migrations: MIGRATIONS.filter(m => m.version <= 3) });
  assert.equal(raw.pragma('user_version', { simple: true }), 3);
  const count = (r, t) => r.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  const before = Object.fromEntries(['channels', 'quota_ledger', 'search_hits', 'searches', 'keyword_changes'].map(t => [t, count(raw, t)]));
  const units = raw.prepare('SELECT SUM(units) AS n FROM quota_ledger').get().n;
  raw.close();

  const db = openDb(file);
  assert.equal(db.migrated.from, 3);
  assert.deepEqual(db.migrated.applied, ['4 search page cursors', '5 scoring proposals', '6 llm prefix-cache tokens', '7 reviewed drafts', '8 creator decisions and trial budgets', '9 weekly feedback and policy controls', '10 settlement contribution', '11 creator advancements', '12 weekly channel observations', '13 creator reserve', '14 track strategy and trials', '15 blind negotiations and loss reserves', '16 daily decline reviews', '17 business contact deduplication', '18 agent recovery checkpoints', '19 parallel market dispatch', '20 acquired user quality', '21 failure evidence', '22 payment reconciliation', '23 persistent contact preferences']);
  assert.ok(db.migrated.backup, 'backed up first');
  assert.equal(count(db.raw, 'search_cursors'), 0, 'no cursor: every keyword starts at page 1');
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM quota_ledger WHERE page IS NOT NULL').get().n, 0, 'old calls: page unknown (all were first pages)');
  assert.deepEqual(Object.fromEntries(Object.keys(before).map(t => [t, count(db.raw, t)])), before);
  assert.equal(db.raw.prepare('SELECT SUM(units) AS n FROM quota_ledger').get().n, units);
  db.close();
  // Running it again changes nothing.
  const again = openDb(file);
  assert.deepEqual(again.migrated.applied, []);
  again.close();
});

test('migration 5: a version-4 file gains the scoring proposals and the experiment column, rows kept', () => {
  const { file } = v1File();
  const raw = new Database(file);
  runMigrations(raw, { file, backup: false, migrations: MIGRATIONS.filter(m => m.version <= 4) });
  const count = (r, t) => r.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  const before = Object.fromEntries(['channels', 'scores', 'score_history', 'quota_ledger', 'deals'].map(t => [t, count(raw, t)]));
  raw.close();
  const db = openDb(file);
  assert.deepEqual(db.migrated.applied, ['5 scoring proposals', '6 llm prefix-cache tokens', '7 reviewed drafts', '8 creator decisions and trial budgets', '9 weekly feedback and policy controls', '10 settlement contribution', '11 creator advancements', '12 weekly channel observations', '13 creator reserve', '14 track strategy and trials', '15 blind negotiations and loss reserves', '16 daily decline reviews', '17 business contact deduplication', '18 agent recovery checkpoints', '19 parallel market dispatch', '20 acquired user quality', '21 failure evidence', '22 payment reconciliation', '23 persistent contact preferences']);
  assert.ok(db.migrated.backup);
  assert.equal(count(db.raw, 'scoring_proposals'), 0);
  assert.equal(count(db.raw, 'scoring_proposal_events'), 0);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM score_history WHERE experiment_id IS NOT NULL').get().n, 0, 'no scoring was in an experiment before');
  assert.deepEqual(Object.fromEntries(Object.keys(before).map(t => [t, count(db.raw, t)])), before);
  db.close();
});

test('migration 6: a version-5 file gains the prefix-cache columns on the LLM ledger, rows kept', () => {
  const { file } = v1File();
  const raw = new Database(file);
  runMigrations(raw, { file, backup: false, migrations: MIGRATIONS.filter(m => m.version <= 5) });
  raw.prepare("INSERT INTO llm_ledger (at, purpose, model, input_tokens, output_tokens, cost_usd) VALUES ('2026-12-01T00:00:00Z', 'score', 'm', 10, 1, 0.5)").run();
  const before = raw.prepare('SELECT COUNT(*) AS n, SUM(cost_usd) AS usd FROM llm_ledger').get();
  raw.close();
  const db = openDb(file);
  assert.deepEqual(db.migrated.applied, ['6 llm prefix-cache tokens', '7 reviewed drafts', '8 creator decisions and trial budgets', '9 weekly feedback and policy controls', '10 settlement contribution', '11 creator advancements', '12 weekly channel observations', '13 creator reserve', '14 track strategy and trials', '15 blind negotiations and loss reserves', '16 daily decline reviews', '17 business contact deduplication', '18 agent recovery checkpoints', '19 parallel market dispatch', '20 acquired user quality', '21 failure evidence', '22 payment reconciliation', '23 persistent contact preferences']);
  assert.ok(db.migrated.backup);
  assert.deepEqual(db.raw.prepare('SELECT COUNT(*) AS n, SUM(cost_usd) AS usd FROM llm_ledger').get(), before);
  const row = db.raw.prepare("SELECT cache_hit_tokens, cache_miss_tokens FROM llm_ledger WHERE model = 'm'").get();
  assert.deepEqual(row, { cache_hit_tokens: null, cache_miss_tokens: null }, 'not reported then');
  db.close();
});

test('migrations: if the backup cannot be written, nothing is migrated and the database does not open', () => {
  const { dir, file } = v1File();
  fs.writeFileSync(path.join(dir, 'backups'), 'a file where the backup folder should be');
  assert.throws(() => openDb(file));
  const raw = new Database(file, { readonly: true });
  assert.equal(raw.pragma('user_version', { simple: true }), 1, 'still version 1');
  assert.ok(!raw.prepare('PRAGMA table_info(channels)').all().some(c => c.name === 'arm'));
  raw.close();
});

test('migrations: a failing step leaves the database as it was', () => {
  const db = openDb(':memory:', { migrate: false });
  const steps = [{
    version: 2,
    name: 'breaks halfway',
    up: (raw) => {
      raw.exec("INSERT INTO settings (key, value) VALUES ('half', '1')");
      raw.exec('ALTER TABLE channels ADD COLUMN half TEXT');
      throw new Error('boom');
    },
  }];
  assert.throws(() => runMigrations(db.raw, { migrations: steps }), /boom/);
  assert.equal(db.raw.pragma('user_version', { simple: true }), 1);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'half'").get().n, 0);
  assert.ok(!db.raw.prepare('PRAGMA table_info(channels)').all().some(c => c.name === 'half'));
  db.close();
});

test('migrations: a new database starts at the latest version, with no backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kol-new-'));
  const db = openDb(path.join(dir, 'new.db'));
  assert.equal(db.raw.pragma('user_version', { simple: true }), LATEST);
  assert.equal(db.migrated.backup, null);
  assert.ok(!fs.existsSync(path.join(dir, 'backups')));
  assert.ok(db.raw.prepare('PRAGMA table_info(quota_ledger)').all().some(c => c.name === 'units'));
  db.close();
});
