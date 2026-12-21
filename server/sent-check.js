// Reconstruct the outbound Message-ID from the claim committed before SMTP.
// The ID identifies a single attempt. It is not a request to resend it.
const { createHash } = require('node:crypto');
const { nowIso } = require('./util');

const address = value => String(value || '').trim().toLowerCase();
const text = value => String(value || '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
const WINDOW_MS = 5 * 60000;

function attemptId(sender, id, started) {
  const from = address(sender);
  const domain = from.split('@')[1];
  if (!domain || !/^[a-z0-9.-]+$/.test(domain)) return null;
  const tag = createHash('sha256').update(JSON.stringify([from, id, started])).digest('hex').slice(0, 40);
  return '<kol.' + tag + '@' + domain + '>';
}

// Only read the original sender's Sent folder. Never infer sending from
// an inbox copy, a draft or a missing search result.
async function findSent(client, user, rows) {
  const folder = (await client.list()).find(f => f.specialUse === '\\Sent' || [...(f.flags || [])].includes('\\Sent'));
  if (!folder?.path) throw Error('Sent folder unavailable');
  const sender = address(user);
  const recipients = new Map();
  let oldest = Infinity;
  let latest = -Infinity;
  for (const row of rows) {
    const at = Date.parse(row.last_attempt_at);
    if (!Number.isFinite(at)) continue;
    oldest = Math.min(oldest, at);
    latest = Math.max(latest, at);
    const to = address(row.to_email);
    if (!recipients.has(to)) recipients.set(to, []);
    recipients.get(to).push({ row, at, expected: attemptId(sender, row.id, row.last_attempt_at) });
  }
  if (!recipients.size) return [];
  const lock = await client.getMailboxLock(folder.path, { readOnly: true });
  try {
    const matches = [];
    const identified = new Set();
    const checkBody = new Map();
    // IMAP's date filters are day-granularity. Check precise times below.
    const days = { since: new Date(oldest - 86400000), before: new Date(latest + 2 * 86400000) };
    for await (const { uid, envelope: e } of client.fetch(days, { uid: true, envelope: true })) {
      if (e?.from?.length !== 1 || address(e.from[0].address) !== sender || e.to?.length !== 1 ||
          !e.messageId || e.cc?.length || e.bcc?.length || e.inReplyTo) continue;
      const to = address(e.to[0].address);
      const at = new Date(e.date).getTime();
      for (const item of recipients.get(to) || []) {
        const { row, expected } = item;
        const hit = { row, messageId: e.messageId };
        if (e.messageId === expected) {
          matches.push(hit);
          identified.add(row.id);
        } else if (!/^<kol\.[a-f0-9]{40}@/i.test(e.messageId) && Math.abs(at - item.at) <= WINDOW_MS &&
            row.subject && row.subject === e.subject && text(row.body).trim()) {
          // Legacy emails or providers that replaced the Message-ID.
          if (!checkBody.has(uid)) checkBody.set(uid, []);
          checkBody.get(uid).push(hit);
        }
      }
    }
    for (const [uid, candidates] of checkBody) {
      const remaining = candidates.filter(hit => !identified.has(hit.row.id));
      if (remaining.length) checkBody.set(uid, remaining);
      else checkBody.delete(uid);
    }
    if (checkBody.size) {
      const { simpleParser } = require('mailparser');
      const uids = [...checkBody.keys()];
      for (let i = 0; i < uids.length; i += 50) {
        const range = uids.slice(i, i + 50).join(',');
        for await (const msg of client.fetch(range, { uid: true, source: true }, { uid: true })) {
          const parsed = await simpleParser(msg.source);
          for (const hit of checkBody.get(msg.uid) || []) {
            if (parsed.messageId === hit.messageId && text(parsed.text) === text(hit.row.body)) matches.push(hit);
          }
        }
      }
    }
    return matches;
  } finally {
    lock.release();
  }
}

async function reconcile(db, account, inbox) {
  if (!account.senderKeys.length || !inbox.findSent) return 0;
  const pending = (await db.query("SELECT id, sender_key, to_email, subject, body, last_attempt_at FROM emails WHERE status='needs_check' AND sent_at IS NULL"))
    .rows.filter(row => account.senderKeys.includes(row.sender_key));
  if (!pending.length) return 0;
  const hits = await inbox.findSent(pending);
  const rows = new Map(), messages = new Map();
  for (const { row, messageId } of hits) {
    rows.set(row.id, (rows.get(row.id) || 0) + 1);
    messages.set(messageId, (messages.get(messageId) || 0) + 1);
  }
  let confirmed = 0;
  for (const { row, messageId } of hits) {
    if (rows.get(row.id) !== 1 || messages.get(messageId) !== 1) continue;
    // Replies and human checks can arrive while IMAP is running.
    const saved = await db.exec(
      "UPDATE emails SET status='sent', sent_at=last_attempt_at, smtp_message_id=?, error=NULL, updated_at=? " +
      "WHERE id=? AND status='needs_check' AND sent_at IS NULL AND sender_key=? AND last_attempt_at=? " +
      "AND to_email=? AND subject IS ? AND body IS ? AND NOT EXISTS (SELECT 1 FROM emails WHERE smtp_message_id=?)",
      [messageId, nowIso(), row.id, row.sender_key, row.last_attempt_at, row.to_email, row.subject, row.body, messageId]
    );
    confirmed += saved.changes;
  }
  return confirmed;
}

module.exports = { attemptId, findSent, reconcile };
