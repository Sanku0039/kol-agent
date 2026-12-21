/**
 * Sending through Gmail SMTP with an app password.
 *
 * A sender is named by a key: 'env' is the Gmail in .env, anything else is
 * a row in `mailboxes`. The key is resolved at send time; if that mailbox
 * is gone or switched off the send fails with SENDER_UNAVAILABLE. It never
 * falls back to another account, because each country has its own Gmail.
 */
const nodemailer = require('nodemailer');
const { fail } = require('./util');

const GMAIL = { host: 'smtp.gmail.com', port: 465 };

function createMailer({ config, db, secrets, createTransport = nodemailer.createTransport, log = console }) {
  const envConfigured = () => !!(config.smtp.user && config.smtp.pass);

  function envSender() {
    return { key: 'env', configured: envConfigured(), from: config.smtp.user || null };
  }

  async function resolve(key) {
    if (key === 'env') {
      if (!envConfigured()) throw fail('SENDER_UNAVAILABLE', 'The .env Gmail (SMTP_USER / SMTP_PASS) is not configured');
      return { from: config.smtp.user, fromName: null, host: config.smtp.host, port: config.smtp.port, user: config.smtp.user, pass: config.smtp.pass };
    }
    const mb = key ? await db.queryOne('SELECT * FROM mailboxes WHERE id = ?', [key]) : null;
    if (!mb) throw fail('SENDER_UNAVAILABLE', 'The Gmail for this country was removed; pick another one in Settings');
    if (mb.status !== 'active') throw fail('SENDER_UNAVAILABLE', `${mb.email} is switched off (${mb.last_error || 'login failed'}); pick another Gmail in Settings`);
    const creds = secrets.decrypt(mb.credentials);
    return { from: mb.email, fromName: mb.from_name, ...GMAIL, user: creds.user, pass: creds.pass };
  }

  const transportFor = (s) => createTransport({ host: s.host, port: s.port, secure: Number(s.port) === 465, auth: { user: s.user, pass: s.pass } });

  /** @returns {{ messageId: string, from: string }} */
  async function send({ senderKey, to, subject, text, fromName = null, attempt = null }) {
    const s = await resolve(senderKey);
    // The name shown in From may differ per market; the address never does.
    const name = fromName || s.fromName;
    if (config.emailDryRun) {
      log.info?.(`[mailer] dry run: ${s.from} → ${to}: ${subject}`);
      return { messageId: `dry-run-${Date.now()}@kol-agent`, from: s.from };
    }
    const info = await transportFor(s).sendMail({
      ...(attempt ? { messageId: require('./sent-check').attemptId(s.from, attempt.id, attempt.started) } : {}),
      from: name ? { name, address: s.from } : s.from,
      to,
      subject,
      text,
      // Replies must reach the inbox we read over IMAP.
      replyTo: s.from,
    });
    return { messageId: info.messageId || null, from: s.from };
  }

  /** Log in without sending: used before a new Gmail is saved. */
  async function verifyLogin({ user, pass, host = GMAIL.host, port = GMAIL.port }) {
    try {
      await transportFor({ host, port, user, pass }).verify();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  return { envSender, resolve, send, verifyLogin };
}

module.exports = { createMailer, GMAIL };
