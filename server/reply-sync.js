/**
 * Gmail reply sync for discovery outreach.
 *
 * Outreach goes out through Gmail SMTP with an app password, and SMTP can't
 * see replies. The same app password also opens Gmail over IMAP, so every
 * few minutes we read each Gmail, match messages to the creators we emailed
 * (by their address), and:
 *   - a reply  → contact becomes 'replied', the text is stored, and the LLM
 *                reads it (reply-analysis.js). There is no automatic
 *                follow-up. A confirmed bounce may permit a known backup;
 *   - a bounce → contact becomes 'failed' with "Bounced: …", so the address
 *                isn't retried and shows up for a manual fix. Two in one UTC
 *                day switch the market's sending off (pauseForBounces).
 *
 * Every pass reads each Gmail's All Mail (the mailbox flagged \All by IMAP
 * SPECIAL-USE, so archived replies count; spam and trash are not read), from
 * a day before its oldest email we sent, with no look-back cap: a reply is
 * matched whenever it arrives. One message per Message-ID. Each account's
 * first and last full pass are recorded (settings 'reply_sync'): replies are
 * verified for an email only inside that span (reply-verification.js), and
 * the outreach page warns when an account has gone 24 hours without one.
 * Off unless REPLY_SYNC_ENABLED=true.
 *
 * Read-only on the mailbox: nothing is marked read, moved or deleted.
 * The IMAP client is injected (`openInbox`) so the matching logic is tested
 * without a network.
 */

const { newId } = require('./util');
const { getSetting, setSetting } = require('./settings');
const sentCheck = require('./sent-check');

const STALE_HOURS = 24;
const MARKETS = ['PK', 'IN', 'BD'];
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

/** A connection error may have no message (AggregateError): then its code. */
const errText = (e) => String(e?.message || e?.code || e?.name || e || 'unknown error').slice(0, 300);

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
  const batch = new Set();
  for (const m of messages) {
    // One message per Message-ID: already stored, or met earlier in this batch.
    if (!m.messageId || seenMessageIds.has(m.messageId) || batch.has(m.messageId)) continue;
    batch.add(m.messageId);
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

/**
 * The mailbox holding every message: the one flagged \All by IMAP
 * SPECIAL-USE (Gmail's "All Mail"), so archived replies are read too. Spam
 * and trash are not in it. None flagged \All: an error, not a silent INBOX.
 */
const ALL = '\\All';
function allMailPath(mailboxes) {
  const m = (mailboxes || []).find(x => x.specialUse === ALL || (x.flags && [...x.flags].includes(ALL)));
  if (!m) {
    const e = new Error('No mailbox flagged \\All (Gmail: turn on "Show in IMAP" for All Mail)');
    e.code = 'NO_ALL_MAIL';
    throw e;
  }
  return m.path;
}

/**
 * Real mailbox over IMAP (imapflow + mailparser), read-only: opened with
 * EXAMINE (readOnly), bodies fetched with BODY.PEEK, so no flag changes and
 * nothing is moved or deleted. One message per Message-ID.
 */
async function openGmailInbox({ user, pass, host = 'imap.gmail.com', port = 993, createClient = (o) => new (require('imapflow').ImapFlow)(o) }) {
  const { simpleParser } = require('mailparser');
  const client = createClient({ host, port, secure: true, auth: { user, pass }, logger: false });
  // A dropped connection is also emitted as 'error'; without a listener that
  // ends the whole server. The call in progress still rejects, so the pass
  // is recorded as failed and the next one reads everything again.
  client.on('error', () => {});
  await client.connect();
  return {
    findSent: rows => sentCheck.findSent(client, user, rows),
    /** Messages since `since` whose sender passes `want(from, subject)`, parsed. */
    async fetchSince(since, want) {
      const path = allMailPath(await client.list());
      const lock = await client.getMailboxLock(path, { readOnly: true });
      try {
        const uids = [];
        for await (const msg of client.fetch({ since }, { uid: true, envelope: true })) {
          const from = msg.envelope?.from?.[0]?.address || '';
          if (want(from, msg.envelope?.subject || '')) uids.push(msg.uid);
        }
        const out = [];
        const ids = new Set();
        if (!uids.length) return out;
        for await (const msg of client.fetch(uids.join(','), { uid: true, source: true }, { uid: true })) {
          const p = await simpleParser(msg.source);
          const id = p.messageId || `uid-${msg.uid}@${user}`;
          if (ids.has(id)) continue;
          ids.add(id);
          out.push({
            messageId: id,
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
 * The inboxes to read, each with the emails it answers for:
 *   'env'        the .env Gmail (SMTP_USER): emails sent with sender key 'env';
 *   <mailbox id> a saved Gmail: the emails it sent;
 *   'inbox'      one Gmail given for reply reading only (REPLY_GMAIL_USER /
 *                _PASS): every email to a creator of any market, matched by
 *                the creator's address; the markets may share one mailbox;
 *   'inbox-PK' … optional: a country's Gmail given for reply reading only
 *                (REPLY_GMAIL_<PK|IN|BD>_USER / _PASS in .env): every email
 *                to a creator of that country, whatever its sender key (each
 *                country sends from its own Gmail; history migrated without
 *                a sender has 'env').
 * The same Gmail given twice is read once, answering for both.
 * `markets` are the countries' mailboxes an account reads, for completeness.
 */
async function senderAccounts({ db, config, secrets }) {
  const accounts = [];
  const add = (acct) => {
    const same = accounts.find(a => lower(a.user) === lower(acct.user));
    if (!same) { accounts.push(acct); return; }
    same.senderKeys = [...new Set([...same.senderKeys, ...acct.senderKeys])];
    same.markets = [...new Set([...same.markets, ...acct.markets])];
    same.marketWide = [...new Set([...same.marketWide, ...acct.marketWide])];
  };
  let byMarket = {};
  try { byMarket = JSON.parse((await db.queryOne("SELECT value FROM settings WHERE key = 'outreach'"))?.value || '{}')?.sender_by_market || {}; } catch { byMarket = {}; }
  const marketsOf = (key) => Object.entries(byMarket).filter(([, k]) => k === key).map(([m]) => m);
  const s = config.smtp || {};
  if (s.user && s.pass && /gmail\.com$/i.test(s.host || '')) add({ key: 'env', user: s.user, pass: s.pass, senderKeys: ['env'], markets: marketsOf('env'), marketWide: [] });
  const rows = (await db.query('SELECT id, email, credentials FROM mailboxes')).rows;
  for (const r of rows) {
    let creds;
    try { creds = secrets.decrypt(r.credentials) || {}; } catch { continue; }
    if (!creds.user || !creds.pass) continue;
    add({ key: r.id, user: creds.user, pass: creds.pass, senderKeys: [r.id], markets: marketsOf(r.id), marketWide: [] });
  }
  const ri = config.replyInbox;
  if (ri?.user && ri?.pass) add({ key: 'inbox', user: ri.user, pass: ri.pass, senderKeys: [], markets: [...MARKETS], marketWide: [...MARKETS] });
  for (const [m, c] of Object.entries(config.replyInboxes || {})) {
    if (c?.user && c?.pass) add({ key: `inbox-${m}`, user: c.user, pass: c.pass, senderKeys: [], markets: [m], marketWide: [m] });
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
 * For the outreach page: is reply sync on, and which inbox has gone more
 * than 24 hours without a full pass (or never had one).
 */
async function syncHealth({ db, config, secrets }, now = new Date()) {
  const enabled = !!config.replySync?.enabled;
  const status = await syncStatus(db);
  const accounts = (await senderAccounts({ db, config, secrets })).map(a => {
    const st = status[a.key] || {};
    const okMs = st.ok_at ? Date.parse(st.ok_at) : NaN;
    const stale = !Number.isFinite(okMs) || now.getTime() - okMs > STALE_HOURS * 3600 * 1000;
    return { key: a.key, user: a.user, markets: a.markets, first_ok_at: st.first_ok_at || null, ok_at: st.ok_at || null, error_at: st.error_at || null, error: st.error || null, stale };
  });
  return { enabled, stale_hours: STALE_HOURS, accounts, stale: enabled ? accounts.filter(a => a.stale).map(a => a.key) : [] };
}

/**
 * One sync pass over every sender inbox.
 * @returns {{ checked:number, replies:number, bounces:number, errors:Array, analyzed:string[] }}
 */
async function syncReplies(deps) {
  const { db, config, secrets, llm, openInbox = openGmailInbox, now = new Date(), log = console } = deps;
  const result = { checked: 0, replies: 0, bounces: 0, confirmed_sent: 0, errors: [], analyzed: [] };
  const accounts = await senderAccounts({ db, config, secrets });

  for (const acct of accounts) {
    const all = (await db.query(
      `SELECT e.id,e.channel_id, COALESCE(e.sent_at, e.last_attempt_at) AS sent_at, e.status, e.sender_key, e.to_email AS email, c.name AS channel_name, c.country,
              s.score AS llm_score, s.status AS llm_status, c.rule_score AS relevance_score
       FROM emails e JOIN channels c ON c.id = e.channel_id LEFT JOIN scores s ON s.channel_id = c.id
       WHERE e.sent_at IS NOT NULL OR e.status = 'needs_check'`
    )).rows;
    const contacts = all.filter(c => c.email && (acct.senderKeys.includes(c.sender_key) || acct.marketWide.includes(c.country)));
    if (!contacts.length) continue;

    const oldest = Math.min(...contacts.map(c => toMs(c.sent_at)).filter(Number.isFinite));
    // No look-back cap: from a day before the oldest email this inbox answers for.
    const since = new Date(oldest - 24 * 3600 * 1000);
    const emails = new Set(contacts.map(c => lower(c.email)));

    let inbox;
    try {
      inbox = await openInbox({ user: acct.user, pass: acct.pass });
      if (!config.demo && !config.emailDryRun && contacts.some(c => c.status === 'needs_check')) {
        try {
          result.confirmed_sent += await sentCheck.reconcile(db, acct, inbox);
        } catch {
          // A hidden or unavailable Sent folder must not prevent reply sync.
          result.errors.push({ account: acct.user, error: 'Sent folder check failed. Unconfirmed messages remain on hold.' });
        }
      }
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
        // The first reply's text stays: a later message (or one recorded
        // before this sync, e.g. migrated history) is never overwritten.
        await db.exec(
          "UPDATE emails SET status = 'replied', sent_at = COALESCE(sent_at, last_attempt_at), reply_text = COALESCE(reply_text, ?), reply_at = COALESCE(reply_at, ?), updated_at = ? WHERE id = ?",
          [body.slice(0, 2000), at, now.toISOString(), c.id]
        );
        result.replies++;
        // Keep the original assessment and store later replies' assessments on their own rows.
        const analysed = await db.queryOne('SELECT reply_analysis,reply_at FROM emails WHERE id = ?', [c.id]);
        const followup = toMs(at)>toMs(analysed.reply_at);
        if (llm?.isConfigured?.() && (followup || !analysed?.reply_analysis)) {
          try {
            const { analyzeReply } = require('./reply-analysis');
            const pr = require('./priority').priorityOf(c).priority;
            const a = await analyzeReply(body, { channel_name: c.channel_name, country: c.country, priority: pr },
              { complete: (args) => llm.complete({ ...args, purpose: 'reply' }) });
            if (followup) await db.exec('UPDATE replies SET analysis=? WHERE message_id=? AND email_id=?',[JSON.stringify(a),r.message.messageId,c.id]);
            else await db.exec('UPDATE emails SET reply_analysis = ? WHERE id = ?', [JSON.stringify(a), c.id]);
            result.analyzed.push(c.id);
          } catch (e) {
            log.warn('[reply-sync] analysis failed:', c.id, e.message);
          }
        }
      }

      require('./decline-review').collect(db);
      const bounced = new Map();
      for (const b of bounces) {
        const c = b.contact;
        const day = (b.message.date || now.toISOString()).slice(0, 10);
        if (c.country) bounced.set(`${c.country} ${day}`, { market: c.country, day });
        await db.exec(
          `INSERT OR IGNORE INTO replies (id, email_id, direction, from_email, to_email, subject, body, message_id, received_at)
           VALUES (?, ?, 'bounce', ?, ?, ?, ?, ?, ?)`,
          [newId(), c.id, b.message.from, acct.user, b.message.subject, String(b.message.text || '').slice(0, 4000), b.message.messageId, b.message.date || now.toISOString()]
        );
        // A real reply wins over a bounce for the same person.
        await db.exec(
          "UPDATE emails SET status = 'failed', sent_at = COALESCE(sent_at, last_attempt_at), error = ?, updated_at = ? WHERE id = ? AND status != 'replied'",
          [`Bounced: ${b.email} does not accept mail`, now.toISOString(), c.id]
        );
        result.bounces++;
      }
      if (bounced.size) {
        const off = await require('./outreach').pauseForBounces(db, [...bounced.values()], { now });
        if (off.length) { result.paused = [...(result.paused || []), ...off]; log.warn('[reply-sync] sending switched off after bounces:', off.join(', ')); }
      }
      for (const channelId of new Set(bounces.map(item=>item.contact.channel_id).filter(Boolean))) {
        if (require('./eligibility').blocked(db,channelId)) continue;
        try {
          const backup=require('./business-contacts').backup(db,channelId);
          const settings=await require('./outreach').getOutreachSettings(db);
          const channel=await db.queryOne('SELECT country FROM channels WHERE id=?',[channelId]);
          if (settings.auto_send_by_market[channel.country]) {
            await require('./outreach').scheduleOutreach(deps,[backup.id],{now});
          }
        } catch (error) {
          if (!['NO_BACKUP','BOUNCE_REQUIRED'].includes(error.code)) throw error;
        }
      }
      // The last pass that read this inbox to the end: replies after it can't be in the database yet.
      const prev = (await syncStatus(db))[acct.key] || {};
      await recordSync(db, acct.key, {
        first_ok_at: prev.first_ok_at || now.toISOString(), ok_at: now.toISOString(), since: since.toISOString(),
        markets: acct.markets, checked: messages.length, replies: replies.length, bounces: bounces.length,
      });
    } catch (e) {
      result.errors.push({ account: acct.user, error: errText(e) });
      log.warn('[reply-sync]', acct.user, errText(e));
      await recordSync(db, acct.key, { error_at: now.toISOString(), error: errText(e) }).catch(() => {});
    } finally {
      if (inbox) await inbox.close();
    }
  }
  return result;
}

/** Every few minutes in the background. Returns a stop function. */
function startReplySync(deps, { everyMs = 5 * 60 * 1000, log = console } = {}) {
  // Off until the operator turns it on (REPLY_SYNC_ENABLED=true), e.g. once the inboxes' credentials are in .env.
  if (!deps.config?.replySync?.enabled) return () => {};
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

module.exports = { allMailPath, STALE_HOURS, syncHealth, syncStatus, toMs, stripQuoted, isBounce, bouncedRecipients, classifyMessages, senderAccounts, syncReplies, openGmailInbox, startReplySync };
