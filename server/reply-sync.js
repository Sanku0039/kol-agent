/**
 * Gmail reply sync for discovery outreach.
 *
 * Outreach goes out through Gmail SMTP with an app password, and SMTP can't
 * see replies. The same app password also opens Gmail over IMAP, so every
 * few minutes we read the sender inbox, match messages to the creators we
 * emailed (by their address), and:
 *   - a reply  → contact becomes 'replied' (stops the automatic follow-up),
 *                the text is stored, and the LLM reads it (reply-analysis.js);
 *   - a bounce → contact becomes 'failed' with "Bounced: …", so the address
 *                isn't retried and shows up for a manual fix.
 *
 * Read-only on the mailbox: nothing is marked read, moved or deleted.
 * The IMAP client is injected (`openInbox`) so the matching logic is tested
 * without a network.
 */

const { newId } = require('./util');
const { getSetting, setSetting } = require('./settings');

const LOOKBACK_CAP_DAYS = 30;
const BOUNCE_FROM = /mailer-daemon@|postmaster@/i;
const BOUNCE_SUBJECT = /delivery status notification|undeliverable|delivery has failed|mail delivery failed|returned mail/i;

const lower = (s) => String(s || '').trim().toLowerCase();

// sent_at is 'YYYY-MM-DD HH:MM:SS' (UTC) from SQLite, a Date from pg.
function toMs(v) {
  if (v instanceof Date) return v.getTime();
  const s = String(v || '');
  if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s)) return Date.parse(s.replace(' ', 'T') + 'Z');
  return Date.parse(s);
}

/** The new part of a reply: cut the quoted original and signatures-of-quotes. */
function stripQuoted(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    // Gmail / Apple: "On Tue, 2 Dec 2026 at 15:00, X <x@y> wrote:" (may wrap onto the next line)
    if (/^\s*On\b.*\bwrote:\s*$/i.test(l) || (/^\s*On\b.*\d/.test(l) && /wrote:\s*$/i.test(lines[i + 1] || ''))) break;
    if (/^\s*-{2,}\s*(Original Message|Forwarded message)\s*-{2,}/i.test(l)) break;
    if (/^\s*From:\s.+/i.test(l) && /^\s*(Sent|Date):\s/i.test(lines[i + 1] || '')) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const isBounce = (from, subject) => BOUNCE_FROM.test(from || '') || BOUNCE_SUBJECT.test(subject || '');

/** Which of our recipients a bounce is about (they appear in its body). */
function bouncedRecipients(text, knownEmails) {
  const body = lower(text);
  return knownEmails.filter(e => e && body.includes(e));
}

/**
 * Pure decision step: messages from the inbox + contacts we emailed →
 * replies and bounces to record. Skips messages already stored and mail
 * older than the email we sent that person.
 *
 * @param {Array<{messageId, from, subject, date, text}>} messages
 * @param {Array<{id, email, sent_at, workspace_id}>} contacts
 * @param {Set<string>} seenMessageIds
 */
function classifyMessages(messages, contacts, seenMessageIds = new Set()) {
  const byEmail = new Map();
  for (const c of contacts) {
    const e = lower(c.email);
    if (e) (byEmail.get(e) || byEmail.set(e, []).get(e)).push(c);
  }
  const known = [...byEmail.keys()];
  const replies = [];
  const bounces = [];
  for (const m of messages) {
    if (!m.messageId || seenMessageIds.has(m.messageId)) continue;
    const when = m.date ? new Date(m.date).getTime() : Date.now();
    const sentBefore = (c) => !c.sent_at || toMs(c.sent_at) <= when + 60 * 1000;

    if (isBounce(m.from, m.subject)) {
      for (const e of bouncedRecipients(m.text, known)) {
        for (const c of byEmail.get(e).filter(sentBefore)) bounces.push({ contact: c, message: m, email: e });
      }
      continue;
    }
    const matches = (byEmail.get(lower(m.from)) || []).filter(sentBefore);
    for (const c of matches) replies.push({ contact: c, message: m, text: stripQuoted(m.text) });
  }
  return { replies, bounces };
}

/** Real inbox over IMAP (imapflow + mailparser). Read-only. */
async function openGmailInbox({ user, pass, host = 'imap.gmail.com', port = 993 }) {
  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const client = new ImapFlow({ host, port, secure: true, auth: { user, pass }, logger: false });
  await client.connect();
  return {
    /** Messages since `since` whose sender passes `want(from, subject)`, parsed. */
    async fetchSince(since, want) {
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      try {
        const uids = [];
        for await (const msg of client.fetch({ since }, { uid: true, envelope: true })) {
          const from = msg.envelope?.from?.[0]?.address || '';
          if (want(from, msg.envelope?.subject || '')) uids.push(msg.uid);
        }
        const out = [];
        if (!uids.length) return out;
        for await (const msg of client.fetch(uids.join(','), { uid: true, source: true }, { uid: true })) {
          const p = await simpleParser(msg.source);
          out.push({
            messageId: p.messageId || `uid-${msg.uid}@${user}`,
            from: p.from?.value?.[0]?.address || '',
            subject: p.subject || '',
            date: p.date ? p.date.toISOString() : null,
            text: p.text || '',
          });
        }
        return out;
      } finally {
        lock.release();
      }
    },
    async close() { try { await client.logout(); } catch { /* already gone */ } },
  };
}

/**
 * Gmail accounts we send from: the .env one (key 'env') and every saved
 * mailbox (key = its id). Each inbox only answers for the emails it sent.
 */
async function senderAccounts({ db, config, secrets }) {
  const accounts = [];
  const s = config.smtp;
  if (s.user && s.pass && /gmail\.com$/i.test(s.host || '')) accounts.push({ key: 'env', user: s.user, pass: s.pass });
  const rows = (await db.query('SELECT id, email, credentials FROM mailboxes')).rows;
  for (const r of rows) {
    let creds;
    try { creds = secrets.decrypt(r.credentials) || {}; } catch { continue; }
    if (!creds.user || !creds.pass) continue;
    accounts.push({ key: r.id, user: creds.user, pass: creds.pass });
  }
  return accounts;
}

/**
 * Per sender key (settings 'reply_sync'): when its inbox was last read to the
 * end (ok_at) and the last error. Reply rates are only complete up to ok_at.
 */
async function recordSync(db, key, patch) {
  const cur = await getSetting(db, 'reply_sync', {});
  const all = cur && typeof cur === 'object' ? cur : {};
  await setSetting(db, 'reply_sync', { ...all, [key]: { ...(all[key] || {}), ...patch } });
}

/** { [sender key]: { ok_at, since, checked, replies, bounces, error_at, error } } */
async function syncStatus(db) {
  return getSetting(db, 'reply_sync', {}) || {};
}

/**
 * One sync pass over every sender inbox.
 * @returns {{ checked:number, replies:number, bounces:number, errors:Array, analyzed:string[] }}
 */
async function syncReplies({ db, config, secrets, llm, openInbox = openGmailInbox, now = new Date(), log = console }) {
  const result = { checked: 0, replies: 0, bounces: 0, errors: [], analyzed: [] };
  const accounts = await senderAccounts({ db, config, secrets });

  for (const acct of accounts) {
    const contacts = (await db.query(
      `SELECT e.id, e.sent_at, e.status, e.to_email AS email, c.name AS channel_name, c.country,
              s.score AS llm_score, s.status AS llm_status, c.rule_score AS relevance_score
       FROM emails e JOIN channels c ON c.id = e.channel_id LEFT JOIN scores s ON s.channel_id = c.id
       WHERE e.sent_at IS NOT NULL AND e.sender_key = ?`,
      [acct.key]
    )).rows.filter(c => c.email);
    if (!contacts.length) continue;

    const oldest = Math.min(...contacts.map(c => toMs(c.sent_at)).filter(Number.isFinite));
    const since = new Date(Math.max(oldest - 24 * 3600 * 1000, now.getTime() - LOOKBACK_CAP_DAYS * 24 * 3600 * 1000));
    const emails = new Set(contacts.map(c => lower(c.email)));

    let inbox;
    try {
      inbox = await openInbox({ user: acct.user, pass: acct.pass });
      const messages = await inbox.fetchSince(since, (from, subject) => emails.has(lower(from)) || isBounce(from, subject));
      result.checked += messages.length;

      const seen = new Set();
      for (const m of messages) {
        if (await db.queryOne('SELECT id FROM replies WHERE message_id = ? LIMIT 1', [m.messageId])) seen.add(m.messageId);
      }
      const { replies, bounces } = classifyMessages(messages, contacts, seen);

      for (const r of replies) {
        const c = r.contact;
        const body = (r.text || r.message.text || '').slice(0, 8000);
        const at = r.message.date || now.toISOString();
        await db.exec(
          `INSERT OR IGNORE INTO replies (id, email_id, direction, from_email, to_email, subject, body, message_id, received_at)
           VALUES (?, ?, 'inbound', ?, ?, ?, ?, ?, ?)`,
          [newId(), c.id, r.message.from, acct.user, r.message.subject, body, r.message.messageId, at]
        );
        await db.exec(
          "UPDATE emails SET status = 'replied', reply_text = ?, reply_at = COALESCE(reply_at, ?), updated_at = ? WHERE id = ?",
          [body.slice(0, 2000), at, now.toISOString(), c.id]
        );
        result.replies++;
        if (llm?.isConfigured?.()) {
          try {
            const { analyzeReply } = require('./reply-analysis');
            const pr = require('./priority').priorityOf(c).priority;
            const a = await analyzeReply(body, { channel_name: c.channel_name, country: c.country, priority: pr },
              { complete: (args) => llm.complete({ ...args, purpose: 'reply' }) });
            await db.exec('UPDATE emails SET reply_analysis = ? WHERE id = ?', [JSON.stringify(a), c.id]);
            result.analyzed.push(c.id);
          } catch (e) {
            log.warn('[reply-sync] analysis failed:', c.id, e.message);
          }
        }
      }

      for (const b of bounces) {
        const c = b.contact;
        await db.exec(
          `INSERT OR IGNORE INTO replies (id, email_id, direction, from_email, to_email, subject, body, message_id, received_at)
           VALUES (?, ?, 'bounce', ?, ?, ?, ?, ?, ?)`,
          [newId(), c.id, b.message.from, acct.user, b.message.subject, String(b.message.text || '').slice(0, 4000), b.message.messageId, b.message.date || now.toISOString()]
        );
        // A real reply wins over a bounce for the same person.
        await db.exec(
          "UPDATE emails SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status != 'replied'",
          [`Bounced: ${b.email} does not accept mail`, now.toISOString(), c.id]
        );
        result.bounces++;
      }
      // The last pass that read this inbox to the end: replies after it can't be in the database yet.
      await recordSync(db, acct.key, { ok_at: now.toISOString(), since: since.toISOString(), checked: messages.length, replies: replies.length, bounces: bounces.length });
    } catch (e) {
      result.errors.push({ account: acct.user, error: e.message });
      log.warn('[reply-sync]', acct.user, e.message);
      await recordSync(db, acct.key, { error_at: now.toISOString(), error: String(e.message).slice(0, 300) }).catch(() => {});
    } finally {
      if (inbox) await inbox.close();
    }
  }
  return result;
}

/** Every few minutes in the background. Returns a stop function. */
function startReplySync(deps, { everyMs = 5 * 60 * 1000, log = console } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await syncReplies({ ...deps, log });
      if (r.replies || r.bounces) log.info(`[reply-sync] ${r.replies} replies, ${r.bounces} bounces`);
    } catch (e) {
      log.warn('[reply-sync] tick failed:', e.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  const first = setTimeout(tick, 15 * 1000);
  first.unref?.();
  return () => { clearInterval(timer); clearTimeout(first); };
}

module.exports = { syncStatus, toMs, stripQuoted, isBounce, bouncedRecipients, classifyMessages, senderAccounts, syncReplies, openGmailInbox, startReplySync };
