const { getSetting } = require('./settings');
const { parseJson, fail, nowIso } = require('./util');
const { median } = require('./video-quality');

const TIERS = ['P1', 'P2', 'P3'];
const GOALS = ['growth', 'reach'];
const INITIAL = { growth: [50, 30, 20], reach: [20, 60, 20] };
const goalOf = (db, market) => getSetting(db, 'goal_' + market, 'growth');

// Shadow scores do not change the historical tier, campaign price or sender.
function features(fit, videos, goal) {
  if (fit == null || videos?.quality == null || videos.confidence == null) return null;
  const scale = Math.min(100, 20 * Math.log10(videos.views + 1));
  const quality = goal === 'reach' ? Math.round((videos.quality + 2 * scale) / 3) : videos.quality;
  return [fit, quality, videos.confidence];
}
const score = (x, w) => x ? Math.round(x.reduce((v, a, i) => v + a * w[i], 0) / 10) / 10 : null;
const outcome = p => p.goal === 'growth' ? p.users : p.views;
const perHundred = rows => rows.reduce((s, p) => s + outcome(p), 0) * 10000 / rows.reduce((s, p) => s + p.cost, 0);

// Evaluate the top half by outcomes per CNY 100. Only fit on earlier
// commitments that were already settled before the validation window.
function evaluate(rows, weights) {
  const top = [...rows].sort((a, b) => score(b.features, weights) - score(a.features, weights))
    .slice(0, Math.floor(rows.length / 2));
  return perHundred(top);
}
function propose(rows, active, after) {
  // A repeat booking cannot appear on both sides of the time split or
  // turn one prolific creator into an entire validation cohort.
  const seen = new Set();
  const data = rows.filter(p => p.settled_at && p.cost > 0 && p.features && (!after || p.signed_at > after))
    .sort((a, b) => a.signed_at.localeCompare(b.signed_at))
    .filter(p => {
      if (seen.has(p.channel_id)) return false;
      seen.add(p.channel_id);
      return true;
    });
  const info = { n: data.length };
  if (data.length < 20) return info;
  const split = Math.floor(data.length * 0.6);
  const holdout = data.slice(split);
  const train = data.slice(0, split).filter(p => p.settled_at < holdout[0].signed_at);
  info.train = train.length;
  info.test = holdout.length;
  if (train.length < 12) return info;
  let best = active;
  for (let a = 10; a <= 80; a += 10) {
    for (let b = 10; b <= 90 - a; b += 10) {
      const w = [a, b, 100 - a - b];
      if (evaluate(train, w) > evaluate(train, best)) best = w;
    }
  }
  info.before = evaluate(holdout, active);
  info.after = evaluate(holdout, best);
  if (info.after > info.before * 1.05) info.proposal = best;
  return info;
}

function rankings(db, market, goal, placements) {
  return TIERS.map(tier => {
    const version = db.raw.prepare(`SELECT * FROM ranking_versions WHERE market=? AND goal=? AND tier=?
      AND retired_at IS NULL ORDER BY id DESC LIMIT 1`).get(market, goal, tier);
    const weights = parseJson(version?.weights, INITIAL[goal]);
    const rows = placements.filter(p => p.tier === tier && p.goal === goal && p.market === market)
      .map(p => ({ ...p, features: parseJson(p.snapshot)?.features }));
    return { tier, version: version?.id || 0, weights, ...propose(rows, weights, version?.at) };
  });
}

function changeWeights(db, market, goal, body, rows) {
  const r = rankings(db, market, goal, rows).find(x => x.tier === body.tier);
  if (!r || body.version !== r.version) throw fail('STALE', 'Refresh the ranking version', 409);
  if (body.action === 'rollback' && r.version) {
    db.raw.prepare('UPDATE ranking_versions SET retired_at=? WHERE id=?').run(nowIso(), r.version);
  } else if (body.action === 'approve_weights' && r.proposal && JSON.stringify(body.weights) === JSON.stringify(r.proposal)) {
    db.raw.prepare('INSERT INTO ranking_versions(market,goal,tier,weights,evidence,at) VALUES(?,?,?,?,?,?)')
      .run(market, goal, r.tier, JSON.stringify(r.proposal), JSON.stringify(r), nowIso());
  } else throw fail('NO_PROPOSAL', 'No matching proposal');
}

function guidance(history, channel, tier) {
  const peers = history.filter(h => h.tier === tier && h.cost > 0);
  const prior = history.filter(h => h.channel_id === channel);
  const prices = peers.map(p => p.cost).sort((a, b) => a - b);
  const unitCost = list => {
    const users = list.reduce((n, r) => n + r.users, 0);
    return users ? Math.round(list.reduce((n, r) => n + r.cost, 0) / users) : null;
  };
  return { n: peers.length, median: median(prices), cpa: unitCost(peers),
    range: prices.length >= 5 ? [prices[Math.floor(prices.length * 0.25)], prices[Math.floor(prices.length * 0.75)]] : null,
    prior: prior.length, previous_cpa: unitCost(prior), usual_users: median(prior.map(h => h.users)) };
}

// Observed outcomes can guide model exploration but never constitute a
// causal estimate. Small strata stay out of the keyword prompt.
async function keywordFeedback(db, market) {
  const goal = await goalOf(db, market);
  const rows = db.raw.prepare(`SELECT json_extract(snapshot,'$.keyword') AS keyword, tier, COUNT(*) AS n,
    ROUND(10000.0 * SUM(CASE WHEN goal='growth' THEN users ELSE views END) / SUM(cost), 2) AS per_100_cny
    FROM placements WHERE market=? AND goal=? AND settled_at IS NOT NULL AND cost>0
    GROUP BY keyword, tier HAVING keyword IS NOT NULL AND COUNT(DISTINCT channel_id)>=5 ORDER BY n DESC LIMIT 20`).all(market, goal);
  return { goal, observed: rows };
}

module.exports = { goalOf, features, score, guidance, GOALS, TIERS, propose, rankings, changeWeights, keywordFeedback };
