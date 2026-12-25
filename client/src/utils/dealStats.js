// Cost per user for imported creator deals. Same rule as the server's
// deal-import.dealOutcome: cost = prepay + weekly settlements, in the deal's
// own currency (PKR / INR / BDT), converted to CNY with that currency's rate;
// a deal pays off when one user costs at most `target_cny`.

/** Units of the deal's currency per 1 CNY. */
export function rateOf(d, settings) {
  const cur = d.currency || 'PKR';
  return settings.rates?.[cur] || (cur === 'PKR' ? settings.cny_rate : null) || settings.cny_rate;
}

export function outcomeOf(d, settings) {
  const rate = rateOf(d, settings);
  const cost = (d.prepay_pkr || 0) + (d.paid_pkr || 0) + (d.cash_delta || 0)*rate/100;
  const perUser = d.users > 0 ? cost / d.users : null;
  let outcome;
  if (!d.payments?.length && !d.users && d.outcome !== 'dead') outcome = 'pending';
  else if (!d.users) outcome = 'no_users';
  else outcome = perUser / rate <= settings.target_cny ? 'profitable' : 'unprofitable';
  return {
    currency: d.currency || 'PKR',
    cost,
    cost_cny: cost / rate,
    per_user_local: perUser,
    per_user_cny: perUser == null ? null : perUser / rate,
    outcome,
  };
}

/** Totals over a list of deals (already filtered by the caller); money in CNY. */
export function summarize(deals, settings) {
  const s = { deals: deals.length, estimated: 0, cost_cny: 0, users: 0, profitable: 0, unprofitable: 0, no_users: 0, pending: 0, by_currency: {} };
  for (const d of deals) {
    const o = outcomeOf(d, settings);
    s.cost_cny += o.cost_cny;
    s.by_currency[o.currency] = (s.by_currency[o.currency] || 0) + o.cost;
    s.users += d.users || 0;
    s[o.outcome]++;
    if (d.estimated) s.estimated++;
  }
  s.per_user_cny = s.users ? s.cost_cny / s.users : null;
  // In local money too when every deal is in one currency.
  const curs = Object.keys(s.by_currency);
  s.currency = curs.length === 1 ? curs[0] : null;
  s.per_user_local = s.currency && s.users ? s.by_currency[s.currency] / s.users : null;
  return s;
}

/** Cost per user by the AI priority of the matched creator (P1/P2/P3). */
export function byPriority(deals, settings) {
  const out = {};
  for (const p of ['P1', 'P2', 'P3']) {
    const list = deals.filter(d => d.matched_priority === p);
    if (list.length) out[p] = summarize(list, settings);
  }
  return out;
}

export const fmtPkr = (n) => (n == null ? '-' : `${Math.round(n).toLocaleString('en-US')}`);
export const fmtMoneyCur = (n, cur) => (n == null ? '-' : `${fmtPkr(n)} ${cur}`);
export const fmtCny = (n) => (n == null ? '-' : `¥${n < 100 ? n.toFixed(1) : Math.round(n).toLocaleString('en-US')}`);
