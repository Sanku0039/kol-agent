/**
 * The send queue: every scheduled email whose time has come goes out from
 * the Gmail it was scheduled under, one at a time.
 *
 * - success → 'sent' with the SMTP message id
 * - the Gmail is gone / switched off → 'failed' at once, with a hint to pick
 *   another Gmail (no silent fallback to another country's account)
 * - any other error → retried twice, 10 minutes apart, then 'failed'
 * - a market paused after scheduling: its emails are left alone (pausing
 *   puts them back to draft, see the outreach settings route)
 */
const { nowIso } = require('./util');
const { getOutreachSettings } = require('./outreach');
const { marketOf } = require('./outreach-email');

const MAX_ATTEMPTS = 3;
const RETRY_MS = 10 * 60 * 1000;

async function processDue({ db, mailer, log = console }, { now = new Date(), max = 20 } = {}) {
  const due = (await db.query(
    `SELECT e.*, c.country FROM emails e JOIN channels c ON c.id = e.channel_id
     WHERE e.status = 'scheduled' AND e.scheduled_at <= ? ORDER BY e.scheduled_at LIMIT ?`,
    [now.toISOString(), max]
  )).rows;
  if (!due.length) return { sent: 0, failed: 0, retried: 0, held: 0 };
  const settings = await getOutreachSettings(db);
  const out = { sent: 0, failed: 0, retried: 0, held: 0 };

  for (const e of due) {
    if (!settings.send_markets.includes(marketOf(e.country))) { out.held++; continue; }
    // Claim it: a second worker (or a stuck tick) can't send it twice.
    const claim = await db.exec("UPDATE emails SET status = 'sending', last_attempt_at = ?, attempts = attempts + 1 WHERE id = ? AND status = 'scheduled'", [nowIso(), e.id]);
    if (!claim.changes) continue;
    try {
      const r = await mailer.send({ senderKey: e.sender_key, to: e.to_email, subject: e.subject, text: e.body, fromName: settings.contacts_by_market[marketOf(e.country)]?.from_name || null });
      await db.exec(
        "UPDATE emails SET status = 'sent', sent_at = ?, smtp_message_id = ?, error = NULL, updated_at = ? WHERE id = ?",
        [nowIso(), r.messageId, nowIso(), e.id]
      );
      out.sent++;
    } catch (err) {
      const attempts = (e.attempts || 0) + 1;
      const final = err.code === 'SENDER_UNAVAILABLE' || attempts >= MAX_ATTEMPTS;
      if (err.code === 'SENDER_UNAVAILABLE' && e.sender_key && e.sender_key !== 'env') {
        await db.exec('UPDATE mailboxes SET last_error = ? WHERE id = ?', [String(err.message).slice(0, 300), e.sender_key]);
      }
      await db.exec(
        `UPDATE emails SET status = ?, scheduled_at = ?, error = ?, updated_at = ? WHERE id = ?`,
        [final ? 'failed' : 'scheduled', final ? e.scheduled_at : new Date(now.getTime() + RETRY_MS).toISOString(),
          String(err.message || err).slice(0, 500), nowIso(), e.id]
      );
      if (final) out.failed++; else out.retried++;
      log.warn?.(`[send-queue] ${e.to_email}: ${err.message}`);
    }
  }
  return out;
}

/**
 * Emails left in 'sending' by a crash may or may not have gone out. A cold
 * email sent twice does more harm than one never sent, so they are not sent
 * again: they wait as 'needs_check' for a person to look in Gmail's Sent.
 */
async function recoverStuck(db, { now = new Date() } = {}) {
  const before = new Date(now.getTime() - 15 * 60 * 1000).toISOString();
  return db.exec("UPDATE emails SET status = 'needs_check' WHERE status = 'sending' AND last_attempt_at < ?", [before]);
}

function startSendQueue(deps, { everyMs = 30 * 1000, log = console } = {}) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await recoverStuck(deps.db);
      const r = await processDue({ ...deps, log });
      if (r.sent || r.failed) log.info(`[send-queue] sent ${r.sent}, failed ${r.failed}`);
    } catch (e) {
      log.warn('[send-queue] tick failed:', e.message);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = { processDue, recoverStuck, startSendQueue, MAX_ATTEMPTS };
