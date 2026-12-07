/**
 * Dated exchange rates (units of local currency per 1 CNY). A change of rate
 * is a new row from its effective date on; old rows are never overwritten,
 * so a settlement converts at the rate in force on its own day.
 */
const { DEFAULT_RATES } = require('./deal-import');
const { nowIso } = require('./util');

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

async function listRates(db) {
  return (await db.query('SELECT * FROM fx_rates ORDER BY currency, effective_date, id')).rows;
}

module.exports = { recordRate, rateOn, listRates };
