// A traffic anomaly is a reversible hold. It never changes an operator's
// rejection, the underlying model score or a previously signed agreement.
const { parseJson, nowIso } = require('./util');
const { sampleQuality } = require('./video-quality');

function hold(raw, id, quality, at = nowIso()) {
  const flagged = quality?.checks?.filter(x => x.high);
  if (!flagged?.length) return false;
  const prior = raw.prepare('SELECT * FROM creator_reserves WHERE channel_id=?').get(id);
  if (prior && prior.phase !== 'trial') {
    // Changing counters on the same upload do not restart the search clock.
    const previous = parseJson(prior.evidence, []);
    if (flagged.every(x => x.id && previous.some(y => y.id === x.id))) return false;
  }
  const saved = raw.prepare(`INSERT INTO creator_reserves(channel_id,market,phase,held_at,evidence)
    SELECT c.id,c.country,'held',?,? FROM channels c LEFT JOIN creator_reviews v ON v.channel_id=c.id
    WHERE c.id=? AND COALESCE(v.decision,'')!='reject'
    ON CONFLICT(channel_id) DO UPDATE SET phase='held', market=excluded.market,
      held_at=excluded.held_at, evidence=excluded.evidence, requested_at=NULL, trigger_runs=NULL, checked_at=NULL,result=NULL
      WHERE creator_reserves.phase!='held' OR creator_reserves.evidence!=excluded.evidence`)
    .run(at, JSON.stringify(flagged), id);
  if (saved.changes) {
    raw.prepare(`UPDATE emails SET status='draft',scheduled_at=NULL,sender_key=NULL
      WHERE channel_id=? AND status='scheduled'`).run(id);
  }
  return !!saved.changes;
}

function backfill(raw) {
  const at = nowIso();
  for (const r of raw.prepare("SELECT channel_id,videos FROM creator_evidence WHERE videos IS NOT NULL").all()) {
    const sample = parseJson(r.videos)?.sample;
    if (Array.isArray(sample) && sample.length === 5 && sample.every(Boolean)) hold(raw, r.channel_id, sampleQuality(sample), at);
  }
  for (const r of raw.prepare(`SELECT o.channel_id,o.videos FROM channel_observations o WHERE o.status='ok'
    AND o.observed_at=(SELECT MAX(observed_at) FROM channel_observations WHERE channel_id=o.channel_id)`).all()) {
    const sample = parseJson(r.videos);
    if (Array.isArray(sample) && sample.length === 5 && sample.every(Boolean)) hold(raw, r.channel_id, sampleQuality(sample), at);
  }
}

// Only two complete, consecutive low-yield searches started after the hold
// can request a fresh check. A request never opens contact permissions.
function requestChecks(db, market) {
  const { LIMITS } = require('./keyword-agent');
  if (!db.raw.prepare("SELECT 1 FROM creator_reserves WHERE market=? AND phase='held' LIMIT 1").get(market)) return 0;
  const runs = require('./adjacent').lowYield(db, market, '', LIMITS.low_new_per_100, true);
  if (!runs) return 0;
  return db.raw.prepare(`UPDATE creator_reserves SET phase='checking', requested_at=?, trigger_runs=?
    WHERE phase='held' AND market=? AND held_at < ?
    AND channel_id IN (SELECT c.id FROM channels c LEFT JOIN creator_reviews v ON c.id=v.channel_id
      WHERE c.country=? AND COALESCE(v.decision,'')!='reject')`)
    .run(nowIso(), JSON.stringify(runs), market, runs[1].at, market).changes;
}

function observe(raw, id, state, videos, at) {
  const r = raw.prepare('SELECT * FROM creator_reserves WHERE channel_id=?').get(id);
  if (r && at <= (r.checked_at || r.requested_at || r.held_at)) return;
  const q = sampleQuality(videos);
  if (q.checks?.some(x => x.high) && hold(raw, id, q, at)) return;
  if (!r || r.phase === 'held') return;
  const previous = new Set(parseJson(r.evidence, []).map(x => x.id));
  const clean = state === 'ok' && q.quality != null && q.alerts.length === 0 &&
    new Set(videos.map(v => v.id)).size === 5 && videos.every(v => v.id && !previous.has(v.id));
  // Missing or inconclusive reads keep the hold. A different suspicious
  // upload starts a fresh hold in the branch above.
  raw.prepare(`UPDATE creator_reserves SET phase=?,checked_at=?,result=? WHERE channel_id=?`)
    .run(clean ? 'trial' : 'checking', at, JSON.stringify(q), id);
  if (!clean) raw.prepare(`UPDATE emails SET status='draft',scheduled_at=NULL,sender_key=NULL
    WHERE channel_id=? AND status='scheduled'`).run(id);
}

function trialBalance(db, batch, id) {
  if (!batch || batch.status !== 'open') return 0;
  const used = db.raw.prepare(`SELECT COALESCE(SUM(MAX(quote,COALESCE(cost,accrued,0))),0) AS spent
    FROM placements WHERE channel_id=? AND batch_id=?`).get(id, batch.id).spent;
  return Math.max(0, Math.min(batch.remaining, Math.floor(batch.cap / 10) - used));
}

module.exports = { hold, backfill, requestChecks, observe, trialBalance };
