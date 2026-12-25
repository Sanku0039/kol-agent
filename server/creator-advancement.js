// A performance tier is scoped to the campaign. It must never rewrite the
// model output, the trial budget or any tier recorded at signing.
const { nowIso, parseJson } = require('./util');
const { median } = require('./video-quality');
const { notify } = require('./policy-notices');
const METRICS = ['views', 'like_rate', 'comment_rate', 'confidence', 'view_growth'];

function existing(db, market, goal) {
  const rows = db.raw.prepare('SELECT * FROM creator_advancements WHERE market=? AND goal=?').all(market, goal);
  return new Map(rows.map(r => [r.channel_id, { at: r.at, ...parseJson(r.evidence) }]));
}

function settled(rows, rule) {
  const now = nowIso();
  return rows.filter(p => p.market === rule.market && p.goal === rule.goal && p.settled_at && p.settled_at <= now)
    .map(p => {
      const outcome = p.goal === 'growth' ? p.users : p.views;
      const weeks = (Date.parse(p.due_at) - Date.parse(p.signed_at)) / 604800000;
      const valid = !p.recon_hold && !p.attribution_fault && Number.isSafeInteger(weeks) && weeks > 0 && Date.parse(p.settled_at) >= Date.parse(p.due_at) &&
        Number.isSafeInteger(p.cost) && p.cost > 0 && Number.isSafeInteger(outcome) && outcome >= 0;
      return { ...p, outcome, weeks, per100: valid ? outcome * 10000 / p.cost : null };
    }).sort((a, b) => a.settled_at.localeCompare(b.settled_at) || a.id.localeCompare(b.id));
}

function candidates(rows, rule, limits = new Map()) {
  const history = settled(rows, rule);
  const latest = new Map();
  for (const p of history) {
    const recent = latest.get(p.channel_id) || [];
    recent.push(p);
    latest.set(p.channel_id, recent.slice(-3));
  }
  const eligible = new Map();
  for (const [id, recent] of latest) {
    if (recent.length < 3 || recent.some(p => p.tier !== 'P3' || p.per100 == null || p.weeks !== recent[0].weeks)) continue;
    const checks = [];
    for (const p of recent) {
      const limit = Math.min(rule.unit_limit, limits.get(p.batch_id) ?? rule.unit_limit);
      if (p.cost * (p.goal === 'growth' ? 1 : 1000) > p.outcome * limit) break;
      // Reconstruct each reference group as of that settlement. Each other
      // creator supplies one latest known result, including zero conversions.
      const peers = new Map();
      for (const q of history) {
        if (q.settled_at > p.settled_at) break;
        if (q.channel_id !== id && q.tier === 'P3' && q.weeks === p.weeks && q.per100 != null)
          peers.set(q.channel_id, q.per100);
      }
      if (peers.size < rule.min_creators) break;
      const baseline = median([...peers.values()]);
      if (p.per100 <= baseline + Number.EPSILON * Math.max(1, baseline)) break;
      checks.push({ id: p.id, at: p.settled_at, per100: p.per100, median: baseline, peers: peers.size, limit });
    }
    if (checks.length === 3) eligible.set(id, { weeks: recent[0].weeks, checks });
  }
  return eligible;
}

function advance(db, rule, rows) {
  const { market, goal } = rule;
  if (!rows.some(p => p.tier === 'P3' && p.goal === goal && p.settled_at)) return;
  const prior = existing(db, market, goal);
  const limited = new Set(db.raw.prepare('SELECT channel_id FROM creator_reserves').all().map(r => r.channel_id));
  const limits = new Map(db.raw.prepare('SELECT id,limit_cost FROM trial_batches WHERE market=? AND goal=?')
    .all(market, goal).map(b => [b.id, b.limit_cost]));
  const add = db.raw.prepare(`INSERT OR IGNORE INTO creator_advancements(market,goal,channel_id,at,evidence)
    VALUES(?,?,?,?,?)`);
  let count = 0;
  for (const [id, evidence] of candidates(rows, rule, limits)) {
    if (limited.has(id) || prior.has(id) || rows.some(p => p.channel_id === id && !p.settled_at)) continue;
    count += add.run(market, goal, id, nowIso(), JSON.stringify(evidence)).changes;
  }
  if (count) notify(db, market, 'medium', goal + ' · ' + count + ' 位博主连续三次结算达标，P3 晋升 P1');
}

// Use only first-signing observations for repeat creators. The keyword agent
// receives aggregate contrasts, never an individual channel or its revenue.
function patterns(db, market, goal, weeks) {
  const promoted = existing(db, market, goal);
  const minimum = Math.max(5, db.raw.prepare('SELECT min_creators FROM cost_rules WHERE market=? AND goal=?')
    .get(market, goal)?.min_creators || 5);
  const result = { promoted: promoted.size, weeks, minimum, traits: [] };
  if (promoted.size < minimum) return result;
  const rows = db.raw.prepare("SELECT * FROM placements WHERE market=? AND goal=? AND tier='P3' AND settled_at IS NOT NULL AND channel_id NOT IN (SELECT channel_id FROM creator_reserves)")
    .all(market, goal);
  const groups = new Map();
  for (const p of settled(rows, { market, goal })) {
    if (p.weeks !== weeks || p.per100 == null) continue;
    if (!groups.has(p.channel_id)) groups.set(p.channel_id, []);
    groups.get(p.channel_id).push(p);
  }
  const winners = [], peers = [];
  for (const [id, group] of groups) {
    if (group.length < 3 || (promoted.has(id) && promoted.get(id).weeks !== weeks)) continue;
    const s = parseJson(group[0].snapshot) || {};
    const v = s.videos?.sample?.length === 5 && !s.videos.alerts?.length ? s.videos : {};
    const features = { views: v.views, like_rate: v.likes, comment_rate: v.comments,
      confidence: v.confidence };
    if (s.growth?.at <= group[0].signed_at && s.growth.engagement != null &&
        !s.growth.alerts?.length && !s.growth.prior_alert) {
      features.view_growth = s.growth.view_growth;
    }
    if (typeof s.keyword === 'string') features.keyword = s.keyword.trim().toLowerCase();
    (promoted.has(id) ? winners : peers).push(features);
  }
  if (winners.length < minimum || peers.length < minimum) return result;
  for (const metric of METRICS) {
    const values = group => group.map(x => x[metric]).filter(Number.isFinite);
    const a = values(winners), b = values(peers);
    if (a.length < minimum || b.length < minimum) continue;
    const ref = median(b);
    for (const dir of [1, -1]) {
      const matches = x => (x - ref) * dir > 0;
      const count = a.filter(matches).length;
      if (count < minimum || count * 3 < 2 * a.length) continue;
      result.traits.push({ metric, direction: dir === 1 ? 'above' : 'below', promoted_median: median(a),
        peer_median: ref, matches: count, n: a.length, peer_matches: b.filter(matches).length, peer_n: b.length });
    }
  }
  const withKeyword = group => group.map(x => x.keyword).filter(Boolean);
  const a = withKeyword(winners), b = withKeyword(peers);
  if (a.length >= minimum && b.length >= minimum) {
    for (const keyword of new Set(a)) {
      const matches = a.filter(k => k === keyword).length;
      if (matches < minimum || matches * 3 < 2 * a.length) continue;
      const other = b.filter(k => k === keyword).length;
      if (other * a.length < matches * b.length) {
        result.traits.push({ metric: 'keyword', keyword, matches, n: a.length, peer_matches: other, peer_n: b.length });
      }
    }
  }
  return result;
}

module.exports = { existing, candidates, advance, patterns };
