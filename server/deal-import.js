/**
 * Turn the operator's work log (one row per creator deal) into deals with
 * spend, users brought and weekly settlements. Pure functions: no DB.
 *
 * Column H holds one settlement per line, e.g.
 *   "6.30——2310（12people+245share earning）"
 * = paid 2,310 PKR that week; the creator's users have reached 12 in total
 * (people is cumulative, not per week) and earned 245 in total.
 * A dashed line, or people dropping back, starts a new round of cooperation.
 */

// The business rule: a creator pays off when one user costs at most this
// many CNY. Fixed on purpose (not a setting), so the result cannot be tuned
// after the fact.
const TARGET_CNY = 20;

// Local currency of each market, and its default rate (units per 1 CNY).
const MARKET_CURRENCY = { PK: 'PKR', IN: 'INR', BD: 'BDT' };
const DEFAULT_RATES = { PKR: 41, INR: 12, BDT: 17 };

const MONTH_LEN = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// Headers we look for (first match wins); positions A..H are the fallback.
const COLUMNS = [
  ['deal_date', /deal\s*date/i, 0],
  ['name', /^\s*name\b/i, 1],
  ['app_id', /app\s*id/i, 2],
  ['deal_status', /payment for the cooperation|whether/i, 3],
  ['link', /link/i, 4],
  ['prepay', /pre\s*-?\s*pay/i, 5],
  ['exposure', /exposure/i, 6],
  ['payments', /effective payment|payment date/i, 7],
];

// Settlement line: month . day, separators (— – - _ spaces), then the rest.
const LINE = /^\s*(\d{1,2})\s*[.\-/]\s*(\d{1,2})\s*[\s\-—–_]*[\-—–_]\s*(.*)$/;
const LEADING_NUMBER = /^\s*([\d,]+(?:\.\d+)?)/;
const PEOPLE = /(\d+)\s*people\s*\+\s*([\d.]+)\s*share/i;
const DIVIDER = /^[\s\-—–_]+$/;
// Statuses that mean the deal produced nothing (or the creator vanished).
const DEAD = /liar|scam|blocked me|banned|ban\b/i;

function columnMap(header) {
  const map = {};
  for (const [key, re, fallback] of COLUMNS) {
    const i = header.findIndex(h => h && re.test(String(h)));
    map[key] = i >= 0 && !Object.values(map).includes(i) ? i : fallback;
  }
  return map;
}

/** Excel date serial (1900 system) → 'YYYY-MM-DD'; text dates pass through. */
function excelDate(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n) && n > 20000 && n < 80000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000).toISOString().slice(0, 10);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
  return m ? m[0] : null;
}

function parseAmount(v) {
  if (v == null) return { value: null, note: null };
  const s = String(v).trim();
  const m = LEADING_NUMBER.exec(s);
  const value = m ? parseFloat(m[1].replace(/,/g, '')) : null;
  const rest = (m ? s.slice(m[0].length) : s).replace(/[()（）]/g, ' ').trim();
  if (value == null && /commission/i.test(s)) return { value: 0, note: 'commission only' };
  return { value, note: rest || null };
}

/**
 * Real date of a settlement. The log was written with the wrong months:
 * monthFix maps the written month to the real one (e.g. {6: 10, 7: 11}).
 * The year comes from the deal date; the day is clamped to the month.
 */
function settlementDate(month, day, dealDate, monthFix = {}) {
  const real = monthFix[month] ?? month;
  if (real < 1 || real > 12) return null;
  const year = dealDate ? parseInt(dealDate.slice(0, 4), 10) : new Date().getUTCFullYear();
  const leap = real === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0);
  const d = Math.max(1, Math.min(day, MONTH_LEN[real - 1] + (leap ? 1 : 0)));
  return `${year}-${String(real).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Settlement lines of one cell. cumulativeLines: prefixes of lines whose
 * amount is the total paid so far in that round (it replaces the earlier
 * weeks of the round instead of adding to them).
 */
function parsePayments(text, { dealDate, monthFix, cumulativeLines = [] } = {}) {
  const payments = [];
  const notes = [];
  let round = 1;
  let lastPeople = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (DIVIDER.test(line)) {
      if (payments.length) { round++; lastPeople = null; }
      continue;
    }
    const m = LINE.exec(line);
    if (!m) { notes.push(line); continue; }
    const rest = m[3].trim();
    const amt = LEADING_NUMBER.exec(rest);
    const ppl = PEOPLE.exec(rest);
    const people = ppl ? parseInt(ppl[1], 10) : null;
    // People only ever grow within a round; a drop means a new round.
    if (people != null && lastPeople != null && people < lastPeople) round++;
    if (people != null) lastPeople = people;
    const cumulative = cumulativeLines.some(prefix => line.startsWith(prefix));
    if (cumulative) for (const p of payments) if (p.round === round) p.counted = false;
    payments.push({
      seq: payments.length + 1,
      round,
      raw: line,
      written: `${m[1]}.${m[2]}`,
      pay_date: settlementDate(parseInt(m[1], 10), parseInt(m[2], 10), dealDate, monthFix),
      amount_pkr: amt ? parseFloat(amt[1].replace(/,/g, '')) : 0,
      counted: true,
      cumulative,
      users_cumulative: people,
      share_earning: ppl ? parseFloat(ppl[2]) : null,
      note: amt ? null : rest || null, // "Ban", "liar", "Not sending it for now"
    });
  }
  return { payments, notes };
}

/** Users brought: the last (highest) cumulative count of each round, summed. */
function usersOf(payments) {
  const top = new Map();
  for (const p of payments) {
    if (p.users_cumulative == null) continue;
    top.set(p.round, Math.max(top.get(p.round) || 0, p.users_cumulative));
  }
  return [...top.values()].reduce((a, b) => a + b, 0);
}

function shareOf(payments) {
  const top = new Map();
  for (const p of payments) {
    if (p.share_earning == null) continue;
    top.set(p.round, Math.max(top.get(p.round) || 0, p.share_earning));
  }
  return top.size ? [...top.values()].reduce((a, b) => a + b, 0) : null;
}

const handleKey = (name) => String(name || '').toLowerCase().replace(/^@/, '').replace(/[^a-z0-9]/g, '');

/**
 * @param {{row:number, cells:(string|null)[]}[]} rows  sheet rows, header first
 * @param {object} opts { market, monthFix, cumulative: [{ row, startsWith }] }
 */
function parseDeals(rows, { market = 'PK', currency, monthFix = {}, cumulative = [] } = {}) {
  const cur = currency || MARKET_CURRENCY[market] || 'PKR';
  if (!rows.length) return [];
  const col = columnMap(rows[0].cells);
  const deals = [];
  for (const r of rows.slice(1)) {
    const c = (i) => {
      const v = r.cells[i];
      return v == null ? null : String(v).trim() || null;
    };
    const name = c(col.name);
    if (!name) continue;
    const dealDate = excelDate(c(col.deal_date));
    const prepay = parseAmount(c(col.prepay));
    const { payments, notes } = parsePayments(c(col.payments), {
      dealDate,
      monthFix,
      cumulativeLines: cumulative.filter(x => x.row === r.row).map(x => x.startsWith),
    });
    const paid = payments.filter(p => p.counted).reduce((a, p) => a + p.amount_pkr, 0);
    const link = c(col.link);
    const status = c(col.deal_status);
    deals.push({
      source_row: r.row,
      market,
      currency: cur,
      name,
      handle_key: handleKey(name),
      app_id: c(col.app_id),
      deal_date: dealDate,
      deal_status: status,
      link,
      prepay_pkr: prepay.value,
      prepay_note: prepay.note,
      exposure: c(col.exposure),
      payments,
      notes: notes.length ? notes.join('\n') : null,
      paid_pkr: round2(paid),
      users: usersOf(payments),
      share_earning: shareOf(payments),
      // No settlement yet, and a status saying it went nowhere.
      dead: DEAD.test(`${link || ''} ${status || ''} ${c(col.prepay) || ''} ${notes.join(' ')}`),
      estimated: false,
    });
  }
  return deals;
}

const round2 = (n) => Math.round(n * 100) / 100;
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * Fill deals that have no settlement yet with the average of the settled
 * ones (the operator's call: the deals happened, the numbers were not
 * collected). Each filled deal and payment is flagged `estimated`.
 *
 * - Settled average: mean weekly spend and mean users per settled deal.
 * - Spread over 4 weekly settlements with the average weekly shape of the
 *   settled deals' first 4 weeks; weeks after `today` are not invented.
 * - Missing prepay: mean prepay of the deals that have one.
 * - A deal whose status says it went nowhere (liar, scammed, banned,
 *   blocked) gets 0 users and no settlements: the prepay was lost.
 */
function estimateMissing(deals, { today = new Date().toISOString().slice(0, 10), weeks = 4 } = {}) {
  const settled = deals.filter(d => d.payments.length && !d.estimated);
  if (!settled.length) return { deals, basis: null };
  const avgPaid = mean(settled.map(d => d.paid_pkr));
  const avgUsers = mean(settled.map(d => d.users));
  const prepays = deals.filter(d => d.prepay_pkr > 0).map(d => d.prepay_pkr);
  const avgPrepay = Math.round(mean(prepays) / 100) * 100;

  // Average share of spend and of users by week 1..weeks (first round).
  const amt = Array(weeks).fill(0);
  const ppl = Array(weeks).fill(0);
  for (const d of settled) {
    const first = d.payments.filter(p => p.round === 1).slice(0, weeks);
    let last = 0;
    for (let k = 0; k < weeks; k++) {
      const p = first[k];
      amt[k] += p ? p.amount_pkr : 0;
      if (p && p.users_cumulative != null) last = p.users_cumulative;
      ppl[k] += last;
    }
  }
  const amtTotal = amt.reduce((a, b) => a + b, 0) || 1;
  const pplFinal = ppl[weeks - 1] || 1;

  const basis = {
    settled: settled.length,
    avg_paid_pkr: round2(avgPaid),
    avg_users: round2(avgUsers),
    avg_prepay_pkr: avgPrepay,
    week_spend_share: amt.map(a => round2(a / amtTotal)),
    week_users_share: ppl.map(p => round2(p / pplFinal)),
  };

  const out = deals.map(d => {
    if (d.payments.length) return d;
    const prepayMissing = d.prepay_pkr == null;
    const prepay = prepayMissing ? (/commission/i.test(d.deal_status || '') ? 0 : avgPrepay) : d.prepay_pkr;
    if (d.dead) {
      return {
        ...d,
        prepay_pkr: prepay,
        estimated: prepayMissing,
        estimate_note: prepayMissing ? 'prepay: average; no users (deal went nowhere)' : null,
        users: 0,
        paid_pkr: 0,
      };
    }
    const users = Math.round(avgUsers);
    const payments = [];
    let given = 0;
    for (let k = 0; k < weeks; k++) {
      const date = addDays(d.deal_date || today, 7 * (k + 1));
      if (date > today) break;
      const cum = Math.round(users * basis.week_users_share[k]);
      const amount = Math.round(avgPaid * (amt[k] / amtTotal));
      given = cum;
      payments.push({
        seq: k + 1, round: 1, raw: null, written: null, pay_date: date, amount_pkr: amount,
        counted: true, cumulative: false, users_cumulative: cum, share_earning: null, note: null, estimated: true,
      });
    }
    const paid = payments.reduce((a, p) => a + p.amount_pkr, 0);
    return {
      ...d,
      prepay_pkr: prepay,
      payments,
      paid_pkr: paid,
      users: given,
      estimated: true,
      estimate_note: `average of ${settled.length} settled deals` + (prepayMissing ? '; prepay: average' : ''),
    };
  });
  return { deals: out, basis };
}

/**
 * Drop settled deals whose cost per user is above maxCny (rate = PKR per
 * 1 CNY). The operator's call: such deals are left out of every figure.
 * They are still stored, marked excluded, so an analysis can show what
 * leaving them out changed. Deals with no users have no cost per user and
 * are kept.
 * @returns {{ kept, dropped: summaries, droppedDeals: the full deals }}
 */
function dropOverCostPerUser(deals, { rate, maxCny }) {
  const kept = [];
  const dropped = [];
  const droppedDeals = [];
  for (const d of deals) {
    const cost = (d.prepay_pkr || 0) + (d.paid_pkr || 0);
    if (d.users > 0 && cost / d.users / rate > maxCny) {
      dropped.push({ name: d.name, source_row: d.source_row, cost_pkr: round2(cost), users: d.users, per_user_cny: round2(cost / d.users / rate) });
      droppedDeals.push(d);
    } else kept.push(d);
  }
  return { kept, dropped, droppedDeals };
}

// ---------------------------------------------------------------------------
// Weekly data from the app backend: per cooperation APP ID, one cell with a
// line per week in the same form as the work log's column H
// ("11.7——2310（12people+245share earning）": fee payable that week, users
// so far). Matched to deals by APP ID; the agent recomputes the ROI.

const APP_ID_HEADER = /app\s*-?\s*id|合作\s*id|应用\s*id/i;
const WEEKS_HEADER = /effective payment|payment date|weekly|settlement|每周|结算|周数据/i;

/** APP IDs as typed or as Excel stores them ("12345.0", padded spaces). */
const normAppId = (v) => String(v ?? '').trim().replace(/\.0+$/, '').toLowerCase();

/**
 * Rows of a weekly export → [{ row, app_id, text }]. The APP ID column is
 * found by its header; the weeks column by its header, else the column whose
 * cells look most like settlement lines.
 */
function parseWeekly(rows) {
  if (!rows.length) return { columns: null, rows: [], no_app_id: 0 };
  const header = rows[0].cells.map(h => (h == null ? '' : String(h)));
  const appCol = header.findIndex(h => APP_ID_HEADER.test(h));
  let weekCol = header.findIndex((h, i) => i !== appCol && WEEKS_HEADER.test(h));
  if (weekCol < 0) {
    const width = Math.max(...rows.map(r => r.cells.length));
    let best = 0;
    for (let i = 0; i < width; i++) {
      if (i === appCol) continue;
      const hits = rows.slice(1).filter(r => String(r.cells[i] ?? '').split(/\r?\n/).some(l => LINE.test(l.trim()))).length;
      if (hits > best) { best = hits; weekCol = i; }
    }
  }
  if (appCol < 0 || weekCol < 0) return { columns: { app_id: appCol, weeks: weekCol }, rows: [], no_app_id: 0 };
  const out = [];
  let noAppId = 0;
  for (const r of rows.slice(1)) {
    const text = r.cells[weekCol] == null ? '' : String(r.cells[weekCol]);
    if (!text.trim()) continue;
    const appId = normAppId(r.cells[appCol]);
    if (!appId) { noAppId++; continue; }
    // app_id is for matching; shown is what the file says, for the report.
    out.push({ row: r.row, app_id: appId, shown: String(r.cells[appCol]).trim().replace(/\.0+$/, ''), text });
  }
  return { columns: { app_id: appCol, weeks: weekCol }, rows: out, no_app_id: noAppId };
}

/**
 * Put newly imported weeks over the ones a deal already has. The same week
 * (same date) is overwritten, never counted twice; estimated weeks are
 * dropped once real ones arrive.
 */
function mergeWeeks(existing, incoming) {
  const key = (p) => p.pay_date || p.raw;
  const byKey = new Map(existing.filter(p => !p.estimated).map(p => [key(p), { ...p }]));
  let added = 0;
  let updated = 0;
  for (const p of incoming) {
    const k = key(p);
    const old = byKey.get(k);
    if (!old) added++;
    else if (old.amount_pkr !== p.amount_pkr || old.users_cumulative !== p.users_cumulative) updated++;
    byKey.set(k, { ...p, estimated: false });
  }
  const list = [...byKey.values()]
    .sort((a, b) => String(a.pay_date || '').localeCompare(String(b.pay_date || '')))
    .map((p, i) => ({ ...p, seq: i + 1 }));
  return { list, added, updated };
}

/** Totals and cost per user. rate = PKR per 1 CNY; target = max CNY per user. */
function dealOutcome(d, { rate, target }) {
  const cost = (d.prepay_pkr || 0) + (d.paid_pkr || 0);
  const perUser = d.users > 0 ? cost / d.users : null;
  let outcome;
  if (!d.payments?.length && !d.users && !d.dead) outcome = 'pending';
  else if (!d.users) outcome = 'no_users';
  else outcome = perUser / rate <= target ? 'profitable' : 'unprofitable';
  return { total_cost_pkr: round2(cost), cost_per_user_pkr: perUser == null ? null : round2(perUser), outcome };
}


module.exports = {
  TARGET_CNY,
  MARKET_CURRENCY,
  DEFAULT_RATES,
  columnMap, excelDate, parseAmount, settlementDate, parsePayments, usersOf, shareOf, handleKey,
  parseDeals, estimateMissing, dealOutcome, dropOverCostPerUser,
  normAppId, parseWeekly, mergeWeeks,
};
