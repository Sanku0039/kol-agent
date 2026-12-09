/**
 * Where an email's reply data comes from, and whether it is verified.
 *
 * History (replies recorded before a reply sync of this app read the
 * mailbox) is reply_unverified: its source could not be checked (no sync
 * record, the old inboxes are gone). An email's replies are verified only
 * when a reply sync covering its mailbox read it from before the email was
 * sent until after its reply window ended (settings 'reply_sync':
 * first_ok_at <= sent_at and sent_at + window <= ok_at). The sync reads the
 * whole mailbox with no look-back cap, so every pass covers the period.
 *
 * Reply rates are given on all emails, verified or not, with two others
 * alongside: emails sent before `compare_before` (2026-10-28 by default:
 * reply rates fell after it and the cause is not found), and verified emails
 * only. Nothing is left out on a guess about which periods are complete.
 *
 * Coverage is kept per market (PK / IN / BD): a sync records which markets'
 * emails its mailbox answers for. One Gmail may answer for all three.
 */
const { getSetting } = require('./settings');

const MAILBOXES = ['PK', 'IN', 'BD'];
const DAY = 86400000;
const DEFAULT_COMPARE_BEFORE = '2026-10-28';

const ms = (v) => {
  if (v == null || v === '') return NaN;
  const s = String(v);
  return Date.parse(/^\d{4}-\d\d-\d\d$/.test(s) ? `${s}T00:00:00Z` : /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
};

/** The reply syncs per mailbox, and the comparison date (analysis setting reply_compare_before). */
async function loadVerification(db) {
  const sync = (await getSetting(db, 'reply_sync', {})) || {};
  const live = Object.fromEntries(MAILBOXES.map(m => [m, []]));
  for (const [key, s] of Object.entries(sync)) {
    if (!s || !Array.isArray(s.markets) || !s.first_ok_at || !s.ok_at) continue;
    for (const m of s.markets) if (live[m]) live[m].push({ key, first_ok_at: s.first_ok_at, ok_at: s.ok_at });
  }
  const a = (await getSetting(db, 'analysis', {})) || {};
  const compareBefore = /^\d{4}-\d\d-\d\d$/.test(String(a.reply_compare_before || '')) ? a.reply_compare_before : DEFAULT_COMPARE_BEFORE;
  return { live, compare_before: compareBefore };
}

/** Were this email's replies read by a sync of ours, over its whole window? */
function replyVerified(model, { market, sent_at }, windowDays) {
  const t = ms(sent_at);
  if (!model || !Number.isFinite(t) || !MAILBOXES.includes(market)) return false;
  const end = t + windowDays * DAY;
  return (model.live[market] || []).some(s => ms(s.first_ok_at) <= t && end <= ms(s.ok_at));
}

/** Sent before the comparison date? */
function sentBefore(model, sentAt) {
  return ms(sentAt) < ms(model?.compare_before || DEFAULT_COMPARE_BEFORE);
}

/** For reports: what the labels rest on. */
function describe(model) {
  return {
    history: 'reply_unverified',
    compare_before: model.compare_before,
    drop_cause: 'not_found',
    live: model.live,
  };
}

module.exports = { MAILBOXES, DEFAULT_COMPARE_BEFORE, loadVerification, replyVerified, sentBefore, describe };
