/**
 * Is an email's reply data complete? Reply rates and R1 only count emails
 * whose replies we can trust were all read; the others are listed apart.
 *
 * The mailbox of an email is its market's Gmail: each country sends from its
 * own (outreach settings sender_by_market), so PK / IN / BD name the three
 * sending mailboxes, also for history migrated without a sender.
 *
 * Two sources, either one makes an email complete for a reply window of W days:
 *   declared  settings 'reply_completeness': per mailbox, periods of sent_at
 *             [from, to) whose replies are taken as complete. For history
 *             this is an ASSUMPTION (scripts/reply-completeness.js infers it
 *             and stores the basis), not verified against the inboxes.
 *   live      a reply sync account that covers the mailbox (settings
 *             'reply_sync', reply-sync.js) has read it since before the email
 *             was sent (first_ok_at <= sent_at) and its last full pass came
 *             after the window ended (sent_at + W <= ok_at). The sync has no
 *             look-back cap, so every pass reads the whole period.
 */
const { getSetting } = require('./settings');

const MAILBOXES = ['PK', 'IN', 'BD'];
const DAY = 86400000;

const ms = (v) => {
  if (v == null || v === '') return NaN;
  const s = String(v);
  return Date.parse(/^\d{4}-\d\d-\d\d$/.test(s) ? `${s}T00:00:00Z` : /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
};

/** Declared periods, cleaned: { [mailbox]: [{ from, to }] } plus the basis text. */
function cleanDeclared(value) {
  const v = value && typeof value === 'object' ? value : {};
  const mailboxes = {};
  for (const m of MAILBOXES) {
    const list = Array.isArray(v.mailboxes?.[m]?.complete) ? v.mailboxes[m].complete : [];
    mailboxes[m] = list.filter(p => Number.isFinite(ms(p?.from)) && Number.isFinite(ms(p?.to)) && ms(p.from) < ms(p.to))
      .map(p => ({ from: String(p.from), to: String(p.to) }));
  }
  return { assumption: v.assumption !== false, basis: v.basis || null, decided_at: v.decided_at || null, notes: v.mailboxes ? Object.fromEntries(MAILBOXES.map(m => [m, v.mailboxes[m]?.note || null])) : {}, mailboxes };
}

/** Everything the check needs, read once. */
async function loadCompleteness(db) {
  const declared = cleanDeclared(await getSetting(db, 'reply_completeness', {}));
  const sync = (await getSetting(db, 'reply_sync', {})) || {};
  // Live coverage per mailbox: the sync accounts that read it.
  const live = Object.fromEntries(MAILBOXES.map(m => [m, []]));
  for (const [key, s] of Object.entries(sync)) {
    if (!s || !Array.isArray(s.markets) || !s.first_ok_at || !s.ok_at) continue;
    for (const m of s.markets) if (live[m]) live[m].push({ key, first_ok_at: s.first_ok_at, ok_at: s.ok_at });
  }
  return { declared, live };
}

/**
 * @param model   from loadCompleteness
 * @param email   { market, sent_at }
 * @returns {{ complete: boolean, source: 'declared'|'live'|null }}
 */
function replyComplete(model, { market, sent_at }, windowDays) {
  const t = ms(sent_at);
  if (!model || !Number.isFinite(t) || !MAILBOXES.includes(market)) return { complete: false, source: null };
  const end = t + windowDays * DAY;
  for (const s of model.live[market] || []) {
    if (ms(s.first_ok_at) <= t && end <= ms(s.ok_at)) return { complete: true, source: 'live' };
  }
  for (const p of model.declared.mailboxes[market] || []) {
    if (ms(p.from) <= t && t < ms(p.to)) return { complete: true, source: 'declared' };
  }
  return { complete: false, source: null };
}

/** For reports: what the flag rests on. */
function describe(model) {
  return {
    assumption: model.declared.assumption,
    basis: model.declared.basis,
    decided_at: model.declared.decided_at,
    declared: model.declared.mailboxes,
    live: model.live,
  };
}

module.exports = { MAILBOXES, cleanDeclared, loadCompleteness, replyComplete, describe };
