/**
 * Numbers behind the KOL Agent's ROI and Analytics pages.
 *
 * Pure functions only (no DB, no env): the routes load rows and
 * hand them here, which keeps the arithmetic testable.
 */

const { utcDay } = require('./outreach-email');

/** One line of the run history: what a KOL Agent run found, wrote and cost. */
function runSummary(run) {
  const step = (k) => (run.steps || []).find(s => s.key === k) || {};
  const search = step('search');
  const contacts = step('contacts');
  const score = step('score');
  const draft = step('draft');
  const send = step('send');
  const cost = (Number(score.detail?.cost_usd) || 0) + (Number(draft.detail?.cost_usd) || 0);
  return {
    id: run.id,
    created_at: run.created_at,
    day: utcDay(run.created_at),
    trigger: run.trigger,
    market: run.market,
    status: run.status,
    found: search.detail?.found ?? null,
    new_creators: search.status === 'done' ? (search.count || 0) : 0,
    with_email: contacts.detail?.with_email ?? 0,
    p1: score.detail?.P1 ?? 0,
    drafted: draft.detail?.drafted ?? 0,
    queued: send.detail?.queued ?? 0,
    quota: (Number(search.detail?.quota_used) || 0) + (Number(contacts.detail?.quota_used) || 0),
    cost_usd: cost,
  };
}

/**
 * Per-day counts for the last `days` UTC days (oldest first): emails sent,
 * replies received, creators who said they're willing.
 */
function dailySeries(contacts, { days = 30, now = new Date() } = {}) {
  const out = [];
  const index = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i)).toISOString().slice(0, 10);
    const row = { day: d, sent: 0, replied: 0, willing: 0 };
    index.set(d, row);
    out.push(row);
  }
  for (const c of contacts) {
    const s = index.get(utcDay(c.sent_at));
    if (s) s.sent++;
    const r = index.get(utcDay(c.reply_at));
    if (r) {
      r.replied++;
      if (c.intent === 'willing') r.willing++;
    }
  }
  return out;
}

module.exports = { runSummary, dailySeries };
