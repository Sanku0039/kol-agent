// Bridge actual, dated payments to a placement. A quote reserves budget but
// is never a payment. No payout coefficients are needed by this module.
const { rateAt } = require('./fx');
const { nowIso, parseJson, fail } = require('./util');
const { TOPICS } = require('./adjacent');

const topic = (market, keyword) => TOPICS.find(t => t[market] === keyword)?.id || 'core';
const weekCount = p => Math.round((Date.parse(p.due_at) - Date.parse(p.signed_at)) / 604800000);
const day = d => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) &&
  new Date(d).toISOString().slice(0, 10) === d;

function available(db, market) {
  return db.raw.prepare(`SELECT id,channel_id,deal_date FROM deals d WHERE market=? AND estimated=0 AND excluded=0
    AND NOT EXISTS(SELECT 1 FROM placements WHERE deal_id=d.id) ORDER BY deal_date DESC`).all(market);
}
function matches(d, p) {
  return d.channel_id === p.channel_id && day(d.deal_date) && d.deal_date >= p.signed_at.slice(0, 10) &&
    d.deal_date <= p.due_at.slice(0, 10) && d.deal_date <= nowIso().slice(0, 10);
}

function link(db, ctx, body) {
  const p = ctx.placements.find(x => x.id === body.id);
  if (!p || p.settled_at || p.deal_id || !available(db, ctx.market).some(d => d.id === body.deal_id && matches(d, p))) {
    throw fail('BAD_DEAL', 'Choose an unused deal for this creator and observation period');
  }
  db.raw.prepare('UPDATE placements SET deal_id=? WHERE id=?').run(body.deal_id, p.id);
}

function series(d, rows, rates, today) {
  if (!day(d.deal_date) || d.deal_date > today || d.prepay_pkr == null || d.prepay_pkr < 0) return null;
  const cents = (v, date) => Math.round(v * 100 / rateAt(rates, d.currency, date));
  let cost = cents(d.prepay_pkr, d.deal_date);
  if (!Number.isSafeInteger(cost)) return null;
  const periods = [];
  let knownUsers = 0;
  for (const w of rows) {
    const prev = periods.at(-1);
    if (!w.counted || w.estimated || w.round !== 1 || w.seq !== periods.length + 1 ||
        !day(w.pay_date) || w.pay_date < d.deal_date || w.pay_date > today ||
        (prev && w.pay_date <= prev.date) || w.amount_pkr == null || w.amount_pkr < 0) return null;
    cost += cents(w.amount_pkr, w.pay_date);
    if (!Number.isSafeInteger(cost)) return null;
    const users = w.users_cumulative;
    if (users != null && (!Number.isSafeInteger(users) || users < knownUsers)) return null;
    if (users != null) knownUsers = users;
    periods.push({ week: w.seq, date: w.pay_date, cost, users });
  }
  return { cost, periods };
}

// Rebuild from source after corrections. Never sum cumulative user counts,
// invent a missing zero or divide by a previous zero-user result.
function evaluate(periods, limit, adjacent) {
  let paused = false;
  let previous;
  return periods.map(w => {
    const row = { ...w, cpa: w.users && w.cost ? Math.round(w.cost / w.users) : null };
    if (adjacent && limit && w.cost > 0 && w.users != null) {
      const improved = previous?.users > 0 && previous.cost > 0 && w.users > previous.users &&
        w.week === previous.week + 1 && Date.parse(w.date) - Date.parse(previous.date) <= 14 * 86400000 &&
        4n * BigInt(w.cost) * BigInt(previous.users) < 3n * BigInt(previous.cost) * BigInt(w.users);
      if (w.cost <= limit * w.users) paused = false;
      else if (paused && improved) {
        paused = false;
        row.recovered = true;
      } else paused = true;
    }
    previous = w;
    return { ...row, paused };
  });
}

function baseline(pool, p, key, n) {
  const seen = new Set();
  const peers = pool.filter(d => {
    if (!d.channel_id || d.channel_id === p.channel_id || d.tier !== p.tier || d.topic !== key ||
        (d.settled_at && d.settled_at >= p.signed_at) || d.periods.length !== n || d.periods.at(-1).date >= p.signed_at.slice(0, 10) || seen.has(d.channel_id)) return false;
    seen.add(d.channel_id);
    return true;
  });
  const converted = peers.filter(d => d.periods.at(-1).users > 0);
  const curve = Array.from({ length: n }, (_, i) => {
    const total = peers.reduce((s, d) => s + d.periods[i].users, 0);
    const cost = peers.reduce((s, d) => s + d.periods[i].cost, 0);
    const fraction = converted.reduce((s, d) => s + d.periods[i].users / d.periods.at(-1).users, 0);
    return { week: i + 1, cpa: total ? Math.round(cost / total) : null,
      share: converted.length >= 5 ? Math.round(1000 * fraction / converted.length) / 1000 : null };
  });
  return { topic: key, n: peers.length, zero: peers.length - converted.length, curve };
}

function refresh(db, market, placements, limit) {
  const changes=require('./payment-reconciliation').reconcile(db,market,placements);
  const rates = db.raw.prepare('SELECT * FROM fx_rates').all();
  const weeks = new Map();
  for (const w of db.raw.prepare(`SELECT w.* FROM deal_weeks w JOIN deals d ON d.id=w.deal_id
    WHERE d.market=? ORDER BY deal_id, seq`).all(market)) {
    if (!weeks.has(w.deal_id)) weeks.set(w.deal_id, []);
    weeks.get(w.deal_id).push(w);
  }
  const today = nowIso().slice(0, 10);
  const sources = new Map();
  const pool = [];
  for (const d of db.raw.prepare(`SELECT d.*,c.found_keyword,p.snapshot,p.goal,p.settled_at,p.tier,p.attribution_fault,p.recon_hold
      FROM deals d LEFT JOIN channels c ON d.channel_id=c.id LEFT JOIN placements p ON d.id=p.deal_id
      WHERE d.market=? AND d.estimated=0 AND d.excluded=0 ORDER BY d.deal_date DESC`).all(market)) {
    const data = series(d, weeks.get(d.id) || [], rates, today);
    if (!data) continue;
    sources.set(d.id, { d, ...data });
    if (d.recon_hold || d.attribution_fault || d.goal && (d.goal !== 'growth' || !d.settled_at)) continue;
    if (!data.periods.length || data.periods.some(w => w.users == null || w.cost <= 0)) continue;
    if (d.goal && d.settled_at.slice(0, 10) > today) continue;
    pool.push({ channel_id: d.channel_id, settled_at: d.settled_at, tier: d.tier || d.tier_at_signing, periods: data.periods,
      topic: topic(market, parseJson(d.snapshot)?.keyword || d.found_keyword) });
  }
  const save = db.raw.prepare('UPDATE placements SET feedback=?, accrued=?,cost=?,users=?,cash_delta=? WHERE id=?');
  for (const p of placements) {
    const adjustments=changes.get(p.id) || [];
    const delta=adjustments.reduce((n,r)=>n+r.delta,0);
    if (p.settled_at && parseJson(p.feedback)?.final && !p.settled_week && delta===p.cash_delta) continue;
    const snap = parseJson(p.snapshot, {});
    const src = sources.get(p.deal_id);
    const valid = src && matches(src.d, p);
    const old = parseJson(p.feedback, {});
    const adjacent = p.goal === 'growth' && snap.trial;
    const rawPeriods=valid ? src.periods.filter(w=>!p.settled_week || w.date<=p.settled_week) : [];
    const adjusted=rawPeriods.map((w,i)=>({...w,cost:w.cost+adjustments.filter(r=>r.date<=w.date).reduce((n,r)=>n+r.delta,0),
      new_users:w.users!=null && (!i || rawPeriods[i-1].users!=null) ? w.users-(i?rawPeriods[i-1].users:0) : null}));
    const periods = valid ? evaluate(adjusted, limit, adjacent) : old.periods || [];
    const last = periods.at(-1);
    const history = p.goal === 'growth' ? baseline(pool, p, topic(market, snap.keyword), weekCount(p)) : null;
    if (p.settled_at) {
      if (p.settled_week && valid && last?.date===p.settled_week && last.users!=null) {
        p.cost=rawPeriods.at(-1).cost+delta;
        p.users=last.users;
      } else p.cost+=delta-p.cash_delta;
    }
    let paused = last?.paused || false;
    // Final confirmation isn't an extra period. An unchanged result must
    // preserve a recovery. Changed final totals override provisional data.
    if (p.settled_at && adjacent && limit && (last?.cost !== p.cost || last?.users !== p.users)) {
      paused = p.cost > p.users * limit;
    }
    const share = history?.curve[last?.week - 1]?.share;
    const feedback = { periods, history, paused, limit: adjacent ? limit : null, final: !!p.settled_at,
      stale: !!(p.deal_id && !valid), early: share != null && share < 0.5 };
    p.accrued = p.cost ?? (valid ? src.cost+delta : p.accrued!=null || delta ? (p.accrued || 0)-p.cash_delta+delta : null);
    p.cash_delta=delta;
    p.feedback = JSON.stringify(feedback);
    save.run(p.feedback,p.accrued,p.cost,p.users,delta,p.id);
  }
}

module.exports = { available, matches, link, series, evaluate, refresh, baseline };
