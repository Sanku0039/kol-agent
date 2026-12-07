/**
 * The statistics the ROI analysis needs, as pure functions.
 *
 *   wilson(k, n)        95% interval for a rate (replies / emails): stays
 *                       inside 0..1 and is honest at small n, unlike p ± 1.96·se
 *   rng(seed)           a seeded generator (mulberry32): same seed, same draws
 *   bootstrapDeals(..)  95% percentile intervals for cost per user, fee per
 *                       deal and users per deal, resampling whole deals
 */

const Z95 = 1.959963984540054;

/** Wilson score interval. @returns {{ rate, lo, hi, k, n }} (rate/lo/hi null when n = 0) */
function wilson(k, n, z = Z95) {
  if (!n) return { rate: null, lo: null, hi: null, k: k || 0, n: 0 };
  const p = k / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return { rate: p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half), k, n };
}

/** mulberry32: a small, fast 32-bit generator. Returns () => [0, 1). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a: a stable 32-bit seed from a string (so each group draws its own numbers). */
function seedOf(text, base = 0) {
  let h = (0x811c9dc5 ^ base) >>> 0;
  for (const ch of String(text)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Value at quantile q of a sorted list (linear between neighbours). */
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Resample deals with replacement; each draw computes
 *   cost per user = Σ cost ÷ Σ users   (a ratio of totals, never a mean of ratios)
 *   fee per deal  = Σ cost ÷ deals
 *   users per deal = Σ users ÷ deals
 * A draw with no users has no cost per user and is left out of that one.
 *
 * @param deals [{ cost, users }]
 * @returns {{ cost_per_user: [lo, hi]|null, fee_per_deal: [lo, hi]|null, users_per_deal: [lo, hi]|null, draws }}
 */
function bootstrapDeals(deals, { iterations = 2000, seed = 1 } = {}) {
  const n = deals.length;
  if (!n) return { cost_per_user: null, fee_per_deal: null, users_per_deal: null, draws: 0 };
  const next = rng(seed);
  const cpu = [];
  const fee = [];
  const users = [];
  for (let b = 0; b < iterations; b++) {
    let c = 0;
    let u = 0;
    for (let i = 0; i < n; i++) {
      const d = deals[Math.floor(next() * n)];
      c += d.cost;
      u += d.users;
    }
    if (u > 0) cpu.push(c / u);
    fee.push(c / n);
    users.push(u / n);
  }
  const ci = (xs) => {
    if (!xs.length) return null;
    xs.sort((a, b) => a - b);
    return [quantile(xs, 0.025), quantile(xs, 0.975)];
  };
  return { cost_per_user: ci(cpu), fee_per_deal: ci(fee), users_per_deal: ci(users), draws: iterations };
}

module.exports = { Z95, wilson, rng, seedOf, quantile, bootstrapDeals };
