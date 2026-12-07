/**
 * Dated exchange rates (units of local currency per 1 CNY). A change of rate
 * is a new row from its effective date on; old rows are never overwritten,
 * so a settlement converts at the rate in force on its own day.
 */
const { DEFAULT_RATES } = require('./deal-import');
const { nowIso } = require('./util');
const { getSetting } = require('./settings');

const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function recordRate(db, currency, rate, { effectiveDate = nowIso().slice(0, 10), note = null } = {}) {
  if (!(currency in DEFAULT_RATES)) throw new Error(`Unknown currency: ${currency}`);
  if (!DATE.test(effectiveDate)) throw new Error(`Bad date: ${effectiveDate}`);
  if (!(Number(rate) > 0)) throw new Error(`Bad rate: ${rate}`);
  await db.exec('INSERT INTO fx_rates (currency, effective_date, rate, note, created_at) VALUES (?, ?, ?, ?, ?)',
    [currency, effectiveDate, Number(rate), note, nowIso()]);
}

/** The rate in force on `date` (latest row from that day or before; the last one entered wins a tie). */
async function rateOn(db, currency, date) {
  const row = await db.queryOne(
    'SELECT rate FROM fx_rates WHERE currency = ? AND effective_date <= ? ORDER BY effective_date DESC, id DESC LIMIT 1',
    [currency, String(date || '').slice(0, 10)]
  );
  return row ? row.rate : DEFAULT_RATES[currency] ?? null;
}

/** The rates in use now (what the ROI page converts with): settings over the defaults. */
async function currentRates(db) {
  const r = (await getSetting(db, 'roi', {})) || {};
  const rates = { ...DEFAULT_RATES };
  for (const [c, v] of Object.entries(r.rates || {})) if (c in rates && Number(v) > 0) rates[c] = Number(v);
  return rates;
}

/**
 * All rows, for converting many dates at once. With no row in force on
 * that date, `fallback` (the rate in use), else the default.
 */
/** The row in force on `date`, or null when there is none. */
function rateRowAt(rows, currency, date) {
  const day = String(date || '').slice(0, 10);
  let best = null;
  for (const r of rows) {
    if (r.currency !== currency || r.effective_date > day) continue;
    if (!best || r.effective_date > best.effective_date || (r.effective_date === best.effective_date && r.id > best.id)) best = r;
  }
  return best;
}

function rateAt(rows, currency, date, fallback = null) {
  const day = String(date || '').slice(0, 10);
  let best = null;
  for (const r of rows) {
    if (r.currency !== currency || r.effective_date > day) continue;
    if (!best || r.effective_date > best.effective_date || (r.effective_date === best.effective_date && r.id > best.id)) best = r;
  }
  return best ? best.rate : fallback ?? DEFAULT_RATES[currency] ?? null;
}

async function listRates(db) {
  return (await db.query('SELECT * FROM fx_rates ORDER BY currency, effective_date, id')).rows;
}

module.exports = { recordRate, rateOn, rateAt, rateRowAt, currentRates, listRates };
