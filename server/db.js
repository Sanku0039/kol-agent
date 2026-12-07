/**
 * SQLite through better-sqlite3, behind a small promise-shaped API:
 *
 *   query(sql, params)    → { rows }
 *   queryOne(sql, params) → row | null
 *   exec(sql, params)     → { changes }
 *   transaction(async tx => …)
 *
 * better-sqlite3 is synchronous, so every call resolves at once. The async
 * shape keeps the modules that take a `db` free to be tested with fakes.
 * A transaction is BEGIN / COMMIT on the one connection: the callback only
 * awaits these calls, which settle as microtasks, so no other request can
 * slip its statements in between.
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { SCHEMA, VIEWS, SCHEMA_VERSION } = require('./schema');
const { runMigrations } = require('./migrations');

/**
 * @param file  path, or ':memory:'
 * @param opts  { backup: copy a file database before migrating it (default true),
 *               migrate: false leaves it at its version until db.migrate() (the
 *               one-off import from the old app fills a version-1 file first), log }
 */
function openDb(file = ':memory:', { backup = true, migrate = true, log = null } = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new Database(file);
  raw.pragma('journal_mode = WAL');
  raw.pragma('busy_timeout = 5000');
  // A new database starts at version 1 (schema.js) and has nothing to back up.
  const isNew = raw.pragma('user_version', { simple: true }) === 0;
  raw.exec(SCHEMA);
  if (isNew) raw.pragma(`user_version = ${SCHEMA_VERSION}`);
  let migrated = migrate ? runMigrations(raw, { file, backup: backup && !isNew, log }) : null;
  raw.exec(VIEWS);

  const cache = new Map();
  const prep = (sql) => {
    let st = cache.get(sql);
    if (!st) {
      st = raw.prepare(sql);
      cache.set(sql, st);
    }
    return st;
  };
  // SQLite has no booleans; undefined is a bug in the caller, make it NULL.
  const norm = (params = []) => params.map(p => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));

  const api = {
    raw,
    file,
    get migrated() { return migrated; },
    /** Apply pending migrations now (for a database opened with migrate: false). */
    migrate(opts = {}) {
      migrated = runMigrations(raw, { file, backup, log, ...opts });
      raw.exec(VIEWS);
      return migrated;
    },
    async query(sql, params) {
      return { rows: prep(sql).all(norm(params)) };
    },
    async queryOne(sql, params) {
      return prep(sql).get(norm(params)) ?? null;
    },
    async exec(sql, params) {
      const r = prep(sql).run(norm(params));
      return { changes: r.changes };
    },
    async transaction(fn) {
      if (raw.inTransaction) return fn(api); // nested: join the outer one
      raw.exec('BEGIN');
      try {
        const out = await fn(api);
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        if (raw.inTransaction) raw.exec('ROLLBACK');
        throw e;
      }
    },
    close() {
      try { raw.close(); } catch { /* already closed */ }
    },
  };
  return api;
}

/** ? placeholders for an IN (...) list. */
const inList = (arr) => arr.map(() => '?').join(',');

module.exports = { openDb, inList };
