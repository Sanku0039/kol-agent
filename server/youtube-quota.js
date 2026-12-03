/**
 * YouTube Data API quota, booked per Pacific-time day (Google resets the
 * 10,000-unit default at midnight in Los Angeles).
 *
 * The count lives in quota_ledger, so a restart never forgets what was
 * spent. better-sqlite3 is synchronous, which lets canCall / record stay
 * synchronous too: a check and its booking can't be split by another call.
 *
 * Costs: search.list 100, channels.list 1, playlistItems.list 1.
 */
const COSTS = { search: 100, channels: 1, playlistItems: 1, videos: 1 };

/** 'YYYY-MM-DD' in America/Los_Angeles. */
function pacificDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find(p => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function createQuota({ db, dailyLimit = 10000, now = () => new Date() }) {
  const raw = db.raw;
  const load = raw.prepare('SELECT used, by_endpoint FROM quota_ledger WHERE day = ?');
  const save = raw.prepare(
    `INSERT INTO quota_ledger (day, used, by_endpoint, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(day) DO UPDATE SET used = excluded.used, by_endpoint = excluded.by_endpoint, updated_at = excluded.updated_at`
  );

  function today() {
    const day = pacificDay(now());
    const row = load.get(day);
    let by = {};
    try { by = row?.by_endpoint ? JSON.parse(row.by_endpoint) : {}; } catch { by = {}; }
    return { day, used: row?.used || 0, byEndpoint: by };
  }

  function costOf(endpoint, count) {
    const unit = COSTS[endpoint];
    if (!unit) throw new Error(`Unknown YouTube endpoint: ${endpoint}`);
    return unit * count;
  }

  /** Would `count` calls to `endpoint` fit in what is left today? */
  function canCall(endpoint, count = 1) {
    const t = today();
    const cost = costOf(endpoint, count);
    return { allowed: t.used + cost <= dailyLimit, used: t.used, cost, dailyLimit };
  }

  function record(endpoint, count = 1) {
    const t = today();
    const cost = costOf(endpoint, count);
    t.byEndpoint[endpoint] = (t.byEndpoint[endpoint] || 0) + cost;
    save.run(t.day, t.used + cost, JSON.stringify(t.byEndpoint), new Date().toISOString());
    return t.used + cost;
  }

  function status() {
    const t = today();
    return { day: t.day, used: t.used, dailyLimit, remaining: Math.max(0, dailyLimit - t.used), byEndpoint: t.byEndpoint };
  }

  function history(days = 30) {
    return raw.prepare('SELECT day, used FROM quota_ledger ORDER BY day DESC LIMIT ?').all(days).reverse();
  }

  return { canCall, record, status, history, COSTS };
}

module.exports = { createQuota, pacificDay, COSTS };
