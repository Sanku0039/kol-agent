const { fail, nowIso, parseJson } = require('./util');

// Public statistics are an early warning only. They never become verified
// target-market views, activations or payments.
function warning(v, baseline) {
  if (!Number.isFinite(v.views) || v.views <= 0) return false;
  const weak = k => Number.isFinite(v[k]) && baseline?.[k] > 0 && v[k] / v.views < baseline[k] / 3;
  return v.likes > v.views ||
    (v.views >= 10000 && v.likes != null && v.comments != null && v.likes / v.views < 0.001 && v.comments / v.views < 0.0001) ||
    (baseline?.views > 0 && v.views >= 4 * baseline.views && (weak('likes') || weak('comments')));
}

const open = `SELECT p.*,c.youtube_id FROM placements p JOIN channels c ON c.id=p.channel_id
  WHERE p.settled_at IS NULL AND p.due_at>? AND c.youtube_id IS NOT NULL`;
const waiting = p => !parseJson(p.feedback)?.periods?.some(w => w.users != null);

function save(db, p, video) {
  if (!video || video.channelId !== p.youtube_id || !Number.isFinite(Date.parse(video.published)) ||
      Date.parse(video.published) < Date.parse(p.signed_at) || Date.parse(video.published) > Date.now()) return false;
  const stats = { id: video.id, views: video.views, likes: video.likes, comments: video.comments,
    at: nowIso(), alert: warning(video, parseJson(p.snapshot)?.videos) };
  return db.raw.prepare(`UPDATE placements SET promotion=? WHERE id=? AND settled_at IS NULL
    AND promotion IS ? AND feedback IS ?`).run(JSON.stringify(stats), p.id, p.promotion, p.feedback).changes === 1;
}

async function link(db, youtube, market, { id, video }) {
  const p = db.raw.prepare(open + ' AND p.market=? AND p.id=?').get(nowIso(), market, id);
  if (!p || !waiting(p) || typeof video !== 'string' || !/^[\w-]{11}$/.test(video) || !youtube.isConfigured()) {
    throw fail('VIDEO', 'Choose an active placement and a valid YouTube video ID before the first results');
  }
  const rows = await youtube.videoStats([video]);
  if (!save(db, p, rows.get(video))) throw fail('VIDEO', 'Verify the channel, publication date and placement');
}

async function refresh(db, youtube) {
  const due = db.raw.prepare(open + ' AND p.promotion IS NOT NULL').all(nowIso()).filter(p =>
    waiting(p) && Date.parse(parseJson(p.promotion)?.at) < Date.now() - 86400000);
  if (!due.length || !youtube.isConfigured()) return;
  const stats = await youtube.videoStats(due.map(p => parseJson(p.promotion).id));
  for (const p of due) save(db, p, stats.get(parseJson(p.promotion).id));
}

module.exports = { link, refresh, waiting, warning };
