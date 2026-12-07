/**
 * The weekly ROI analysis, frozen in roi_snapshots: what the numbers were on
 * the day, with the parameters used and a hash of the data, so a later
 * backtest or audit reads them as they were and not as they are now.
 */
const crypto = require('crypto');
const { roiFeedback } = require('./roi-analysis');
const { parseJson } = require('./util');

async function createSnapshot(db, { trigger = 'manual', now = new Date() } = {}) {
  const data = await roiFeedback(db, { now: now.toISOString() });
  const json = JSON.stringify(data);
  const hash = crypto.createHash('sha256').update(json).digest('hex');
  await db.exec('INSERT INTO roi_snapshots (created_at, trigger, params, data, data_hash) VALUES (?, ?, ?, ?, ?)',
    [now.toISOString(), trigger, JSON.stringify(data.params), json, hash]);
  const row = await db.queryOne('SELECT id FROM roi_snapshots WHERE data_hash = ? ORDER BY id DESC LIMIT 1', [hash]);
  return { id: row.id, created_at: now.toISOString(), data_hash: hash };
}

async function listSnapshots(db, limit = 52) {
  return (await db.query('SELECT id, created_at, trigger, data_hash FROM roi_snapshots ORDER BY id DESC LIMIT ?', [limit])).rows;
}

/** One snapshot with its data (as stored); 'latest' for the newest. */
async function getSnapshot(db, id) {
  const row = id === 'latest'
    ? await db.queryOne('SELECT * FROM roi_snapshots ORDER BY id DESC LIMIT 1')
    : await db.queryOne('SELECT * FROM roi_snapshots WHERE id = ?', [Number(id)]);
  if (!row) return null;
  return { id: row.id, created_at: row.created_at, trigger: row.trigger, data_hash: row.data_hash, params: parseJson(row.params, {}), data: parseJson(row.data, null) };
}

/** ISO 8601 week of a date in UTC, e.g. '2026-W50' (weeks start on Monday). */
function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow); // the Thursday of this week decides the year
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/**
 * Due when this ISO week has no weekly snapshot yet. Read from the table,
 * so a restart in the same week does not take a second one.
 */
async function snapshotDue(db, now = new Date()) {
  const week = isoWeek(now);
  const recent = (await db.query("SELECT created_at FROM roi_snapshots WHERE trigger = 'weekly' ORDER BY id DESC LIMIT 5")).rows;
  return !recent.some(r => isoWeek(new Date(r.created_at)) === week);
}

async function snapshotTick(db, now = new Date()) {
  if (!(await snapshotDue(db, now))) return null;
  return createSnapshot(db, { trigger: 'weekly', now });
}

/** Checks every hour; takes one snapshot per ISO week. */
function startSnapshotScheduler(deps, { everyMs = 3600000, log = console } = {}) {
  const tick = () => snapshotTick(deps.db).then(s => s && log.info(`[roi] weekly snapshot ${s.id}`)).catch(e => log.warn('[roi] snapshot failed:', e.message));
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = { isoWeek, createSnapshot, listSnapshots, getSnapshot, snapshotDue, snapshotTick, startSnapshotScheduler };
