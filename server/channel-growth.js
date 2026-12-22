// Historical decisions never join to a mutable channel counter. Each weekly
// observation is append-only, timestamped after the public reads complete.
const { median, sampleQuality } = require('./video-quality');
const { parseJson } = require('./util');

const DAY = 86400000;
const iso = date => date.toISOString();
const count = n => n != null && n !== '' && Number.isSafeInteger(Number(n)) && Number(n) >= 0 ? Number(n) : null;

function handleOf(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return null;
    const handle = decodeURIComponent(u.pathname.split('/')[1]);
    return /^@[^\s/?#]+$/.test(handle) ? handle : null;
  } catch { return null; }
}

function due(db, now, limit) {
  const week = iso(new Date(now - 7 * DAY)).slice(0, 10);
  const yesterday = iso(new Date(now - DAY)).slice(0, 10);
  return db.raw.prepare(`SELECT c.id, c.url, COALESCE(NULLIF(c.youtube_id,''),o.youtube_id) AS yt
      FROM channels c LEFT JOIN channel_observations o ON o.channel_id=c.id AND o.observed_at=(
        SELECT MAX(observed_at) FROM channel_observations WHERE channel_id=c.id)
      LEFT JOIN creator_reserves r ON r.channel_id=c.id AND r.phase='checking' AND r.checked_at IS NULL
      WHERE r.channel_id IS NOT NULL OR o.observed_at IS NULL OR substr(o.observed_at,1,10) <= CASE WHEN o.status='failed' THEN ? ELSE ? END
      ORDER BY r.channel_id IS NULL, o.observed_at, c.id LIMIT ?`).all(yesterday, week, limit);
}

// Read at most one bounded batch per tick. Retries are accounted for by the
// quota ledger as well. An exhausted budget leaves the work due for next time.
async function tick({ db, youtube, quota, config }, clock = () => new Date()) {
  const cap = config.youtube.growthQuota;
  if (!cap || config.demo || !youtube.isConfigured()) return 0;
  const status = quota.status();
  const runId = 'growth-' + status.day;
  const left = Math.min(status.remaining, cap - quota.runUsed(runId));
  if (left < 3) return 0;
  const rows = due(db, clock(), Math.min(25, Math.floor(left / 3)));
  if (!rows.length) return 0;
  return quota.tagged({ runId, runLimit: cap }, async () => {
    const known = rows.filter(c => c.yt).map(c => c.yt);
    const items = new Map();
    if (known.length) {
      for (const item of await youtube.channels([...new Set(known)], ['statistics','contentDetails'])) items.set(item.id, item);
    }
    const pending = [];
    const save = db.raw.prepare(`INSERT INTO channel_observations(channel_id,observed_at,youtube_id,status,subscribers,median_views,videos)
      VALUES(?,?,?,?,?,?,?)`);
    const record = (c, state, subs = null, videos = []) => {
      const at = iso(clock());
      db.raw.transaction(() => {
        save.run(c.id, at, c.yt || null, state, subs, median(videos.map(v => v.views)), JSON.stringify(videos));
        require('./creator-reserve').observe(db.raw, c.id, state, videos, at);
      })();
    };
    for (const c of rows) {
      try {
        const handle = c.yt ? null : handleOf(c.url);
        const item = c.yt ? items.get(c.yt) : handle && await youtube.channelByHandle(handle);
        if (!item?.id) { record(c, 'unavailable'); continue; }
        c.yt = item.id;
        const subs = item.statistics?.hiddenSubscriberCount ? null : count(item.statistics?.subscriberCount);
        const playlist = item.contentDetails?.relatedPlaylists?.uploads;
        if (!playlist) { record(c, 'partial', subs); continue; }
        const uploads = await youtube.playlistItems(playlist, 5);
        pending.push({ c, subs, ids: [...new Set(uploads.map(v => v.id).filter(Boolean))].slice(0, 5) });
      } catch (e) {
        if (e.code === 'QUOTA_EXHAUSTED') throw e;
        record(c, 'failed');
      }
    }
    const ids = pending.flatMap(r => r.ids);
    const stats = ids.length ? await youtube.videoStats(ids) : new Map();
    for (const { c, subs, ids } of pending) {
      const videos = ids.map(id => stats.get(id)).filter(v => v && v.channelId === c.yt && !v.live &&
        count(v.views) != null && Date.parse(v.published) <= clock().getTime())
        .map(v => ({ id: v.id, published: v.published, views: count(v.views),
          likes: count(v.likes), comments: count(v.comments) }));
      record(c, videos.length === 5 ? 'ok' : 'partial', subs, videos);
    }
    return rows.length;
  });
}

function trend(latest, previous, at) {
  if (!latest || latest.observed_at > at) return null;
  const row = { at: latest.observed_at, status: latest.status, subscribers: latest.subscribers,
    median_views: latest.median_views, videos: parseJson(latest.videos, []), potential: false };
  const current = sampleQuality(row.videos);
  row.alerts = current.alerts;
  if (current.checks) row.checks = current.checks;
  row.engagement = current.quality == null ? null : median(row.videos.map(v => (v.likes + v.comments) / v.views));
  if (!previous || previous.youtube_id !== latest.youtube_id ||
      Date.parse(at) - Date.parse(row.at) > 9 * DAY) return row;
  const gap = Date.parse(latest.observed_at) - Date.parse(previous.observed_at);
  if (gap < 6 * DAY || gap > 9 * DAY) return row;
  const delta = (a, b) => a != null && b > 0 ? (a - b) / b : null;
  row.previous_at = previous.observed_at;
  row.subscriber_growth = delta(latest.subscribers, previous.subscribers);
  if (latest.status === 'ok' && previous.status === 'ok')
    row.view_growth = delta(latest.median_views, previous.median_views);
  if (row.view_growth > 0) {
    const prior = sampleQuality(parseJson(previous.videos, []));
    row.prior_alert = prior.alerts.length > 0;
    if (prior.checks) row.prior_checks = prior.checks;
    row.potential = row.engagement != null && !row.alerts.length && !row.prior_alert;
  }
  return row;
}

// Only verified comparisons can improve priority. Hidden subscriber counts
// and the absolute size of a following have no bearing on this comparison.
function comparePotential(a, b) {
  if (!a?.potential || !b?.potential) return Number(!!b?.potential) - Number(!!a?.potential);
  return b.view_growth - a.view_growth || b.median_views - a.median_views || b.engagement - a.engagement;
}

function reader(db, at) {
  const read = db.raw.prepare(`SELECT * FROM channel_observations WHERE channel_id=? AND observed_at<=?
    ORDER BY observed_at DESC LIMIT 2`);
  const held = db.raw.prepare('SELECT 1 FROM creator_reserves WHERE channel_id=? AND held_at<=?');
  return id => {
    const [last, previous] = read.all(id, at);
    const row = trend(last, previous, at);
    if (row?.potential && held.get(id, at)) row.potential = false;
    return row;
  };
}

function asOf(db, id, at) {
  return reader(db, at)(id);
}

function report(db, market, at) {
  const rows = db.raw.prepare(`SELECT id,COALESCE(name,url) AS name FROM channels WHERE country=? ORDER BY name`).all(market);
  const read = reader(db, at);
  return rows.map(c => ({ ...c, ...read(c.id) })).sort(comparePotential);
}

function start(deps) {
  if (!deps.config.youtube.growthQuota || deps.config.demo || !deps.youtube.isConfigured()) return () => {};
  let busy = false;
  async function run() {
    if (busy || !deps.db.raw.open) return;
    busy = true;
    try { await tick(deps); }
    catch (e) { if (e.code !== 'QUOTA_EXHAUSTED') console.warn('[growth] weekly batch deferred', e.code || 'read_error'); }
    finally { busy = false; }
  }
  const timer = setInterval(run, 30 * 60000);
  timer.unref();
  run();
  return () => clearInterval(timer);
}

module.exports = { asOf, reader, comparePotential, report, tick, start };
