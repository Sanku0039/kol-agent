const { fail, newId, nowIso } = require('./util');

// All money in this ledger is integer CNY cents, including unpaid commitments.
function money(n) {
  if (!Number.isSafeInteger(n) || n <= 0 || n > 1e11) throw fail('BAD_AMOUNT', 'Enter a positive amount in cents');
  return n;
}
function latest(db, market) {
  const b = db.raw.prepare('SELECT * FROM trial_batches WHERE market=? ORDER BY rowid DESC LIMIT 1').get(market);
  if (!b) return null;
  const s = db.raw.prepare(`SELECT COUNT(*) AS n, COUNT(settled_at) AS settled,
    COALESCE(SUM(max(quote, COALESCE(cost,accrued,0))),0) AS committed, COALESCE(SUM(cost),0) AS spent,
    SUM(CASE WHEN goal='growth' THEN users ELSE views END) AS results
    FROM placements WHERE batch_id=?`).get(b.id);
  const unit = b.goal === 'growth' ? 1 : 1000;
  const unitCost = s.results ? s.spent * unit / s.results : null;
  const closed = !!b.sealed_at || s.committed >= b.cap;
  let status = 'open';
  if (closed) {
    if (s.n > s.settled) status = 'waiting';
    else if (s.n && (!s.results || unitCost > b.limit_cost || s.spent > b.cap)) status = 'paused';
    else status = 'complete';
  }
  return { ...b, ...s, remaining: Math.max(0, b.cap - s.committed), unit_cost: unitCost, status };
}

function openBatch(db, market, goal, body) {
  const b = latest(db, market);
  if (b && ['open', 'waiting'].includes(b.status)) throw fail('ACTIVE_BATCH', 'Close and settle the previous batch first');
  if (b?.status === 'paused') {
    if (body.resume !== b.id || !body.note?.trim()) throw fail('STOP_LOSS', 'A human review and restart reason are required');
    db.raw.prepare('UPDATE trial_batches SET resumed_at=?,resume_reason=? WHERE id=?').run(nowIso(), body.note.trim(), b.id);
  }
  db.raw.prepare('INSERT INTO trial_batches(id,market,goal,cap,limit_cost,opened_at) VALUES(?,?,?,?,?,?)')
    .run(newId(), market, goal, money(body.cap), money(body.limit_cost), nowIso());
}

function checkCapacity(b, goal, body) {
  if (!b || b.id !== body.batch_id || b.goal !== goal || b.status !== 'open') throw fail('NO_BATCH', 'An open P3 batch for this goal is required');
  if (money(body.quote) > b.remaining) throw fail('OVER_BUDGET', 'This commitment would exceed the batch limit');
}

module.exports = { money, latest, openBatch, checkCapacity };
