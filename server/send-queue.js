/**
 * The send queue: every scheduled email whose time has come goes out from
 * the Gmail it was scheduled under, one at a time.
 *
 * The cap and the gap between two emails are planned when an email is
 * queued, and checked again here: after the server was off for a while the
 * plan no longer holds, and everything overdue must not go out at once.
 * - more than OVERDUE_MIN late → refresh evidence and scores, then replan unsent outreach
 * - the Gmail has reached today's cap → planned for a later day
 * - the Gmail's last email was less than SPACING_MIN ago → waits for the next tick
 * - success → 'sent' with the SMTP message id
 * - the Gmail is gone / switched off → 'failed' at once, with a hint to pick
 *   another Gmail (no silent fallback to another country's account)
 * - confirmed non-acceptance → retried twice, 10 minutes apart, then 'failed'
 * - ambiguous SMTP result → 'needs_check', never retried automatically
 * - a market paused after scheduling: its emails are left alone (pausing
 *   puts them back to draft, see the outreach settings route)
 */
const { nowIso } = require('./util');
const { getOutreachSettings, replanSends, senderState } = require('./outreach');
const { marketOf, SPACING_MIN } = require('./outreach-email');

const { blocked } = require('./eligibility');
const MAX_ATTEMPTS = 3;
const RETRY_MS = 10 * 60 * 1000;
const OVERDUE_MIN = 30;

// The socket may close after submission, even when the error says CONN.
// Only an explicit rejection or a known pre-delivery error permits replay.
function notAccepted(err) {
  return (Number.isInteger(err.responseCode) && err.responseCode >= 400 && err.responseCode < 600) ||
    ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EDNS', 'EAUTH', 'ETLS'].includes(err.code) ||
    ['EHLO', 'HELO', 'STARTTLS', 'AUTH', 'MAIL FROM', 'RCPT TO'].includes(err.command);
}

/** @param now  a fixed time, for tests; left out, the clock is read as it goes. */
async function processDue({ db, mailer, refreshQueue, log = console }, { now: fixed } = {}) {
  const clock = () => fixed || new Date();
  const dueNow = async () => (await db.query(
    `SELECT e.*, c.country FROM emails e JOIN channels c ON c.id = e.channel_id
     WHERE e.status = 'scheduled' AND e.scheduled_at <= ? ORDER BY e.scheduled_at, e.id`,
    [clock().toISOString()]
  )).rows;
  const out = { sent: 0, failed: 0, retried: 0, held: 0, replanned: 0 };
  let due = await dueNow();
  if (!due.length) return out;
  if (db.raw.prepare("SELECT 1 FROM agent_runs WHERE status='running' AND json_extract(recovery,'$.state')='checking'").get()) {
    out.held=due.length;
    return out;
  }
  const settings = await getOutreachSettings(db);
  const live = (e) => settings.send_markets.includes(marketOf(e.country));
  const replan = async (rows, why) => {
    await replanSends(db, rows, { now: clock(), settings });
    out.replanned += rows.length;
    log.info?.(`[send-queue] ${rows.length} emails planned again: ${why}`);
  };

  const overdue = due.filter(e => live(e) && Date.parse(e.scheduled_at) < clock().getTime() - OVERDUE_MIN * 60000);
  if (overdue.length) {
    const firstContacts = overdue.some(email=>!email.attempts);
    let pending=overdue;
    if (firstContacts) {
      pending=(await db.query(`SELECT e.*,c.country FROM emails e JOIN channels c ON c.id=e.channel_id
        WHERE e.status='scheduled' AND e.attempts=0`)).rows.filter(live);
      try {
        if (refreshQueue) await refreshQueue(pending,clock());
      } catch (error) {
        log.warn?.('[send-queue] recovery review incomplete:',error.code || error.message);
        out.held+=due.length;
        return out;
      }
      const candidates=await require('./channels').candidatesByIds(db,pending.map(email=>email.channel_id));
      const ranked=await require('./priority').rankLive(db,candidates);
      const positions=new Map(ranked.map((candidate,index)=>[candidate.id,index]));
      const eligible=[];
      for (const email of pending) {
        const hold=blocked(db,email.channel_id);
        if (hold) {
          await db.exec("UPDATE emails SET status='draft',scheduled_at=NULL,sender_key=NULL,error=? WHERE id=? AND status='scheduled'",
            [hold,email.id]);
          out.held++;
        } else eligible.push(email);
      }
      pending=eligible.sort((a,b)=>positions.get(a.channel_id)-positions.get(b.channel_id));
    }
    await replan(pending, `more than ${OVERDUE_MIN} minutes late; current ranking`);
    // Retried submissions keep their existing retry handling.
    const retries=overdue.filter(email=>email.attempts);
    if (firstContacts && retries.length) await replan(retries, 'overdue delivery retries');
    due = await dueNow();
  }

  const resting = new Set(); // Gmails that send nothing more in this tick
  for (const e of due) {
    if (!live(e)) { out.held++; continue; }
    if (resting.has(e.sender_key)) continue;
    const { sentToday, lastAt } = await senderState(db, e.sender_key, clock());
    if (sentToday >= settings.daily_cap) {
      resting.add(e.sender_key);
      await replan(due.filter(x => live(x) && x.sender_key === e.sender_key && !x.done), 'the daily cap is reached');
      continue;
    }
    if (lastAt && clock().getTime() - lastAt < SPACING_MIN * 60000) { resting.add(e.sender_key); continue; }
    e.done = true;
    if (require('./business-contacts').duplicate(db,e)) {
      await db.exec(`UPDATE emails SET status='draft',scheduled_at=NULL,sender_key=NULL,error='already_emailed'
        WHERE id=? AND status='scheduled'`,[e.id]);
      out.held++;
      continue;
    }
    const hold = blocked(db, e.channel_id,e.to_email);
    if (hold) {
      await db.exec("UPDATE emails SET status = 'draft', scheduled_at = NULL, sender_key = NULL, error = ? WHERE id = ? AND status = 'scheduled'", [hold, e.id]);
      out.held++;
      continue;
    }
    // Claim it: a second worker (or a stuck tick) can't send it twice.
    const started = clock().toISOString();
    const claim = await db.transaction(async()=>{
      if (blocked(db,e.channel_id,e.to_email)) return {changes:0};
      const day=started.slice(0,10);
      const slot=db.raw.prepare(`INSERT INTO sender_slots VALUES(?,?,?,?)
        ON CONFLICT(sender_key) DO UPDATE SET day=excluded.day,
        claimed=CASE WHEN sender_slots.day=excluded.day THEN MAX(sender_slots.claimed,?)+1 ELSE ? END,
        last_claim_at=excluded.last_claim_at
        WHERE (sender_slots.day<>excluded.day OR MAX(sender_slots.claimed,?)<?)
          AND julianday(sender_slots.last_claim_at)<=julianday(?)`).run(
          e.sender_key,day,sentToday+1,started,sentToday,sentToday+1,sentToday,settings.daily_cap,
          new Date(clock().getTime()-SPACING_MIN*60000).toISOString());
      if(!slot.changes)return {changes:0};
      const saved=await db.exec(`UPDATE emails SET status='sending',last_attempt_at=?,attempts=attempts+1
      WHERE id=? AND status='scheduled' AND scheduled_at=? AND NOT EXISTS(
        SELECT 1 FROM emails other WHERE other.id<>emails.id
        AND lower(trim(other.to_email))=lower(trim(emails.to_email))
        AND (other.status IN ('sent','replied','sending','needs_check') OR other.sent_at IS NOT NULL))`,
      [started,e.id,e.scheduled_at]);
      if(!saved.changes) throw Object.assign(Error('Email claim changed'),{code:'CLAIM_CHANGED'});
      return saved;
    }).catch(error=>{
      if(error.code==='CLAIM_CHANGED')return {changes:0};
      throw error;
    });
    if (!claim.changes) continue;
    let receipt;
    try {
      receipt = await mailer.send({ senderKey: e.sender_key, to: e.to_email, subject: e.subject, text: e.body,
        fromName: settings.contacts_by_market[marketOf(e.country)]?.from_name || null, attempt: { id: e.id, started } });
    } catch (err) {
      if (err.code !== 'SENDER_UNAVAILABLE' && !notAccepted(err)) {
        await db.exec(
          "UPDATE emails SET status = 'needs_check', error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND last_attempt_at = ?",
          ['SMTP result unknown. Check the sending account before retrying.', nowIso(), e.id, started]
        );
        out.held++;
        continue;
      }
      const attempts = (e.attempts || 0) + 1;
      const final = err.code === 'SENDER_UNAVAILABLE' || attempts >= MAX_ATTEMPTS;
      if (err.code === 'SENDER_UNAVAILABLE') {
        resting.add(e.sender_key);
        require('./policy-notices').notify(db, e.country, 'critical',
          '发件账号不可用，当前账号已停止本轮发送。请检查账号。', 'sender-' + e.sender_key + '-' + clock().toISOString().slice(0, 10));
      }
      if (err.code === 'SENDER_UNAVAILABLE' && e.sender_key && e.sender_key !== 'env') {
        await db.exec('UPDATE mailboxes SET last_error = ? WHERE id = ?', [String(err.message).slice(0, 300), e.sender_key]);
      }
      await db.exec(
        `UPDATE emails SET status = ?, scheduled_at = ?, error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND last_attempt_at = ?`,
        [final ? 'failed' : 'scheduled', final ? e.scheduled_at : new Date(clock().getTime() + RETRY_MS).toISOString(),
          String(err.message || err).slice(0, 500), nowIso(), e.id, started]
      );
      if (final) out.failed++; else out.retried++;
      log.warn?.(`[send-queue] ${e.to_email}: ${err.message}`);
      continue;
    }
    // SMTP succeeded. Retry only the local receipt write. If both attempts
    // fail, leave the claim intact for recoverStuck, even across a restart.
    const sentAt = clock().toISOString();
    const saveReceipt = () => db.exec(
      "UPDATE emails SET status = 'sent', sent_at = ?, smtp_message_id = ?, error = NULL, updated_at = ? WHERE id = ? AND status IN ('sending', 'needs_check') AND last_attempt_at = ?",
      [sentAt, receipt.messageId, nowIso(), e.id, started]
    );
    try { await saveReceipt(); }
    catch { await saveReceipt(); }
    out.sent++;
  }
  return out;
}

/**
 * Emails left in 'sending' by a crash may or may not have gone out. A cold
 * email sent twice does more harm than one never sent, so they are not sent
 * again: 'needs_check' waits for Sent-folder reconciliation or a manual check.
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

module.exports = { processDue, recoverStuck, startSendQueue, MAX_ATTEMPTS, OVERDUE_MIN };
