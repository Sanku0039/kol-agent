/**
 * YouTube Data API quota, booked per Pacific-time day (Google resets the
 * 10,000-unit default at midnight in Los Angeles).
 *
 * Every call is one row in quota_ledger: day, endpoint, units, and the run,
 * market and keyword it was made for. Those tags come from the async context
 * (`tagged`), so the code that runs a search or reads a channel's uploads
 * does not pass them along by hand. better-sqlite3 is synchronous, which
 * lets canCall / record stay synchronous too: a check and its booking can't
 * be split by another call.
 *
 * The day's limit is the lower of the API quota (config) and the project's
 * own cap (`cap()`, the agent setting), and is checked against the ledger.
 *
 * Costs: search.list 100, channels.list 1, playlistItems.list 1, videos.list 1.
 */
const { AsyncLocalStorage } = require('async_hooks');

const COSTS = { search: 100, channels: 1, playlistItems: 1, videos: 1 };

/** 'YYYY-MM-DD' in America/Los_Angeles. */
function pacificDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find(p => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * @param p.db          openDb() handle
 * @param p.dailyLimit  the API's daily quota
 * @param p.cap         () => number|null, the project's own daily cap
 */
function createQuota({ db, dailyLimit = 10000, cap = () => null, now = () => new Date() }) {
  const raw = db.raw;
  const tags = new AsyncLocalStorage();
  const usedOn = raw.prepare('SELECT COALESCE(SUM(units), 0) AS used FROM quota_ledger WHERE day = ?');
  const byEndpointOn = raw.prepare('SELECT endpoint, SUM(units) AS units FROM quota_ledger WHERE day = ? GROUP BY endpoint');
  const usedByRun = raw.prepare('SELECT COALESCE(SUM(units), 0) AS used FROM quota_ledger WHERE run_id = ?');
  const insert = raw.prepare(
    'INSERT INTO quota_ledger (day, at, market, keyword, endpoint, units, run_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );

  function limit() {
    const c = Number(cap());
    return c > 0 ? Math.min(dailyLimit, c) : dailyLimit;
  }

  function costOf(endpoint, count) {
    const unit = COSTS[endpoint];
    if (!unit) throw new Error(`Unknown YouTube endpoint: ${endpoint}`);
    if (!Number.isInteger(count) || count <= 0) throw new Error(`Quota units must be a positive whole number of calls, got ${count}`);
    const cost = unit * count;
    if (!Number.isInteger(cost) || cost <= 0) throw new Error(`Quota units must be a positive whole number, got ${cost}`);
    return cost;
  }

  /** Run fn with these tags (merged over the current ones) on every call inside. */
  function tagged(t, fn) {
    return tags.run({ ...(tags.getStore() || {}), ...t }, fn);
  }

  /** Would `count` calls to `endpoint` fit in what is left today? */
  function canCall(endpoint, count = 1) {
    const used = usedOn.get(pacificDay(now())).used;
    const cost = costOf(endpoint, count);
    const max = limit();
    return { allowed: used + cost <= max, used, cost, dailyLimit: max };
  }

  function record(endpoint, count = 1) {
    const cost = costOf(endpoint, count);
    const at = now();
    const t = tags.getStore() || {};
    insert.run(pacificDay(at), at.toISOString(), t.market || null, t.keyword || null, endpoint, cost, t.runId || null);
    return usedOn.get(pacificDay(at)).used;
  }

  function status() {
    const day = pacificDay(now());
    const used = usedOn.get(day).used;
    const max = limit();
    const byEndpoint = {};
    for (const r of byEndpointOn.all(day)) byEndpoint[r.endpoint] = r.units;
    return { day, used, dailyLimit: max, apiLimit: dailyLimit, remaining: Math.max(0, max - used), byEndpoint };
  }

  /** Units booked by one run (its searches and channel lookups). */
  const runUsed = (runId) => usedByRun.get(runId).used;

  function history(days = 30) {
    return raw.prepare('SELECT day, SUM(units) AS used FROM quota_ledger GROUP BY day ORDER BY day DESC LIMIT ?').all(days).reverse();
  }

  return { canCall, record, status, history, tagged, runUsed, COSTS };
}

module.exports = { createQuota, pacificDay, COSTS };
