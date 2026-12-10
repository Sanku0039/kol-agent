/**
 * Where an email's reply data comes from.
 *
 *   legacy_mailbox  sent from the old app's mailbox, which can no longer be
 *                   opened; its sends and replies were confirmed as real by
 *                   the operator. Imported, so no SMTP message id of ours.
 *   synced          sent by this app, and read by its reply sync: either the
 *                   reply was found there, or a full pass ran after the reply
 *                   window ended and found none.
 *   awaiting_sync   sent by this app, no full pass after its window yet.
 *
 * Every source counts in the reply rates, R1 and the analysis; the source is
 * stated next to the numbers, never used to leave emails out. Alongside the
 * rate on all emails comes the rate on emails sent before `compare_before`
 * (2026-10-28 by default): replies fell after it and the cause is not found.
 *
 * A pass reads All Mail from before the oldest email its mailbox answers
 * for (settings 'reply_sync': since, ok_at, markets), so one pass covers an
 * email when since <= sent_at and sent_at + window <= ok_at.
 */
const { getSetting } = require('./settings');

const MAILBOXES = ['PK', 'IN', 'BD'];
const SOURCES = ['legacy_mailbox', 'synced', 'awaiting_sync'];
const DAY = 86400000;
const WINDOW_DAYS = 7;
const DEFAULT_COMPARE_BEFORE = '2026-10-28';

const ms = (v) => {
  if (v == null || v === '') return NaN;
  const s = String(v);
  return Date.parse(/^\d{4}-\d\d-\d\d$/.test(s) ? `${s}T00:00:00Z` : /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
};

/** The reply syncs per market, and the comparison date (analysis setting reply_compare_before). */
async function loadVerification(db) {
  const sync = (await getSetting(db, 'reply_sync', {})) || {};
  const live = Object.fromEntries(MAILBOXES.map(m => [m, []]));
  for (const [key, s] of Object.entries(sync)) {
    if (!s || !Array.isArray(s.markets) || !s.ok_at) continue;
    for (const m of s.markets) if (live[m]) live[m].push({ key, since: s.since || s.first_ok_at || null, ok_at: s.ok_at });
  }
  const a = (await getSetting(db, 'analysis', {})) || {};
  const compareBefore = /^\d{4}-\d\d-\d\d$/.test(String(a.reply_compare_before || '')) ? a.reply_compare_before : DEFAULT_COMPARE_BEFORE;
  return { live, compare_before: compareBefore };
}

/**
 * The source of one sent email's reply data.
 * @param {{ market, sent_at, reply_at, smtp_message_id }} email
 */
function replySource(model, { market, sent_at, reply_at, smtp_message_id }, windowDays = WINDOW_DAYS) {
  if (!smtp_message_id) return 'legacy_mailbox';
  if (reply_at) return 'synced';
  const t = ms(sent_at);
  const end = t + windowDays * DAY;
  const covered = (model?.live?.[market] || []).some(s => ms(s.since) <= t && end <= ms(s.ok_at));
  return covered ? 'synced' : 'awaiting_sync';
}

/** How many emails come from each source. */
function countSources(model, emails, windowDays = WINDOW_DAYS) {
  const out = Object.fromEntries(SOURCES.map(s => [s, 0]));
  for (const e of emails) if (e.sent_at) out[replySource(model, e, windowDays)]++;
  return out;
}

/** Sent before the comparison date? */
function sentBefore(model, sentAt) {
  return ms(sentAt) < ms(model?.compare_before || DEFAULT_COMPARE_BEFORE);
}

/** For reports and pages: what the sources are, and what is not known. */
function describe(model) {
  return {
    history: 'legacy_mailbox',
    history_confirmed_by: 'operator',
    live_source: 'synced',
    compare_before: model.compare_before,
    drop_cause: 'not_found',
    live: model.live,
  };
}

/** Sources over every sent email, for the pages that show reply numbers. */
async function sourceSummary(db) {
  const { marketOf } = require('./outreach-email');
  const model = await loadVerification(db);
  const rows = (await db.query(
    'SELECT e.sent_at, e.reply_at, e.smtp_message_id, c.country FROM emails e JOIN channels c ON c.id = e.channel_id WHERE e.sent_at IS NOT NULL'
  )).rows.map(e => ({ ...e, market: marketOf(e.country) || null }));
  return { counts: countSources(model, rows), compare_before: model.compare_before, drop_cause: 'not_found' };
}

module.exports = { MAILBOXES, SOURCES, DEFAULT_COMPARE_BEFORE, loadVerification, replySource, countSources, sourceSummary, sentBefore, describe };
