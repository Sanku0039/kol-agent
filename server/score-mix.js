// Learn how much each source contributes to creator fit. Risk tiers and
// permissions stay independent of the ranking learned from paid placements.
const { tierOf, BANDS } = require('./priority');
const { parseJson, nowIso } = require('./util');

const INITIAL = { rule: 0 };
const valid = n => Number.isFinite(n) && n >= 0 && n <= 100;

// Map a rule score's historical percentile onto the AI tier's score range.
// Freeze this map before evaluating later placements. Ties share a midpoint.
function calibrate(train, tier) {
  const i = BANDS.findIndex(b => b.tier === tier);
  const lo = Math.max(0, BANDS[i].min);
  const hi = i ? BANDS[i - 1].min - 1 : 100;
  const counts = Array(101).fill(0);
  for (const p of train) counts[Math.round(p.rule)]++;
  let below = 0;
  return counts.map(n => {
    const value = lo + (hi - lo) * (below + n / 2) / train.length;
    below += n;
    return Math.round(value * 100) / 100;
  });
}

function fit(ai, rule, mix = INITIAL) {
  if (!valid(ai)) return null;
  const mapped = valid(rule) && mix.scale?.[Math.round(rule)];
  if (!mix.rule || !valid(mapped)) return ai;
  return Math.round(ai * (100 - mix.rule) + mapped * mix.rule) / 100;
}

// Compare the same number of top-ranked creators, weighting outcomes by
// actual spend. Identical scores share the final slot proportionally.
function evaluate(rows, mix) {
  const ranked = rows.map(p => ({ p, score: fit(p.ai, p.rule, mix) })).sort((a, b) => b.score - a.score);
  const k = Math.floor(rows.length / 2);
  const cut = ranked[k - 1].score;
  const higher = ranked.filter(r => r.score > cut).length;
  const fraction = (k - higher) / ranked.filter(r => r.score === cut).length;
  let cost = 0, results = 0, contribution = 0;
  for (const { p, score } of ranked) {
    if (score < cut) break;
    const factor = score === cut ? fraction : 1;
    cost += p.cost * factor;
    results += p.outcome * factor;
    if (p.contribution != null) contribution += p.contribution * factor;
  }
  const roi = rows.every(p => Number.isSafeInteger(p.contribution)) ? (contribution - cost) / cost : null;
  return { per100: results * 10000 / cost, roi };
}

function learn(placements, active, since, excluded, weeks) {
  const seen = new Set();
  const paired = [];
  const now = nowIso();
  for (const p of [...placements].sort((a, b) => a.signed_at.localeCompare(b.signed_at) || a.id.localeCompare(b.id))) {
    const s = parseJson(p.snapshot) || {};
    const outcome = p.goal === 'growth' ? p.users : p.views;
    if (!Number.isFinite(Date.parse(p.settled_at)) || p.settled_at > now || p.settled_at < p.due_at || (since && p.signed_at <= since) ||
        Date.parse(p.due_at) - Date.parse(p.signed_at) !== weeks * 604800000 ||
        !Number.isSafeInteger(p.cost) || p.cost <= 0 || !Number.isSafeInteger(outcome) || outcome < 0 ||
        s.weeks !== weeks || !valid(s.llm_score) || !valid(s.rule_score) || tierOf(s.llm_score) !== p.tier ||
        seen.has(p.channel_id)) continue;
    seen.add(p.channel_id);
    paired.push({ ...p, ai: s.llm_score, rule: s.rule_score, outcome });
  }
  const info = { n: paired.length, weeks };
  if (paired.length < 20) return info;
  const split = Math.floor(paired.length * 0.6);
  const test = paired.slice(split);
  const train = paired.slice(0, split).filter(p => p.settled_at < test[0].signed_at);
  info.train = train.length;
  info.test = test.length;
  if (train.length < 12) return info;

  const scale = calibrate(train, train[0].tier);
  let best = active;
  let result = evaluate(train, active);
  // For equal improvements, prefer the smallest change from the active mix.
  const grid = Array.from({ length: 11 }, (_, i) => 10 * i)
    .sort((a, b) => Math.abs(a - active.rule) - Math.abs(b - active.rule));
  for (const rule of grid) {
    if (rule === active.rule || excluded.includes(rule)) continue;
    const candidate = rule ? { rule, scale } : INITIAL;
    const trial = evaluate(train, candidate);
    if (trial.per100 > result.per100) {
      best = candidate;
      result = trial;
    }
  }
  info.before = evaluate(test, active);
  info.after = evaluate(test, best);
  info.candidate = best.rule;
  if (best !== active && info.after.per100 > info.before.per100 * 1.05) {
    // Growth maximizes activations at a fixed spend. The cost policy still
    // enforces the CPA limit and remaining budget before deployment.
    if (train[0].goal === 'reach' && info.after.roi != null &&
        (info.after.roi < 0 || info.after.roi < info.before.roi)) info.roi_blocked = true;
    else info.proposal = best;
  }
  return info;
}

module.exports = { INITIAL, fit, learn };
