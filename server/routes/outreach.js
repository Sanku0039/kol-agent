/**
 * Email outreach: drafts to check, the send queue, replies, the stages the
 * operator ticks after the email, and the sending Gmails.
 */
const { eligibility, blocked } = require('../eligibility');
const express = require('express');
const { sourceSummary } = require('../reply-verification');
const { handle } = require('./http');
const { fail, newId, nowIso, parseJson, EMAIL_SHAPE } = require('../util');
const { inList } = require('../db');
const o = require('../outreach-email');
const priority = require('../priority');
const out = require('../outreach');
const { listCandidates, candidatesByIds } = require('../channels');
const { syncReplies, syncHealth } = require('../reply-sync');

const SENT = ['sent'];
const QUEUED = ['scheduled', 'sending'];

function itemOf(r, e) {
  const { email, source } = out.outreachEmailOf(r);
  const contacts = r.contacts;
  return {
    channel_id: r.id,
    channel_name: r.channel_name,
    channel_url: r.channel_url,
    country: r.country,
    subscribers: r.subscribers ?? null,
    avg_views: r.avg_views ?? null,
    found_at: r.created_at,
    source: r.source,
    priority: r.priority,
    priority_score: r.priority_score,
    advanced_from: r.advanced_from,
    rule_weight: r.rule_weight || 0,
    priority_source: r.priority_source,
    email,
    email_source: source,
    contacts_checked: !!contacts,
    // Only a shared mailbox (info@, support@…) was found: a person has to look for the creator's own.
    generic_email: email ? null : contacts?.generic_emails?.[0]?.value || null,
    // Only an address with a misspelt mail service (gmail.co): a person decides what it should be.
    typo_email: out.typoEmailOf(r),
    primary_channel: contacts?.primary?.channel || null,
    whatsapp: contacts?.whatsapp?.find(w => w.how !== 'phone')?.value || null,
    whatsapp_draft: r.whatsapp_draft,
    has_wa_groups: !!contacts?.whatsapp_groups?.length,
    draft_status: r.draft_status,
    draft_error: r.draft_error,
    draft_issues: r.draft_issues || [],
    draft_approved_at: r.draft_approved_at || null,
    contact: e ? {
      id: e.id,
      status: e.status,
      to_email: e.to_email,
      subject: e.subject,
      // Only drafts carry their body (they are edited on screen); a sent
      // email is fetched when "view email" is opened.
      body: e.status === 'draft' ? e.body : null,
      scheduled_send_at: e.scheduled_at,
      sent_at: e.sent_at,
      send_error: e.error,
      sender_key: e.sender_key,
      reply_at: e.reply_at,
      reply_content: e.reply_text || null,
      reply_analysis: parseJson(e.reply_analysis, null),
      contacted_at: e.contacted_at || null,
      cooperated_at: e.cooperated_at || null,
    } : null,
  };
}

module.exports = function outreachRoutes(deps) {
  const { db, llm, tasks, mailer, secrets, config } = deps;
  const r = express.Router();

  async function draftable(channelIds, { regenerate = false } = {}) {
    const rows = channelIds ? await candidatesByIds(db, channelIds) : await listCandidates(db);
    const gates = eligibility(db, rows.map(x => x.id));
    return rows.filter(x => !gates.get(x.id).block && out.outreachEmailOf(x).email && o.marketOf(x.country)
      && x.draft_status !== 'pending'
      && (!x.email_id || (x.email_status === 'draft' && ((regenerate && !x.draft_approved_at) || x.draft_status === 'error'))));
  }

  r.get('/overview', handle(async () => {
    require('../decline-review').collect(db);
    const settings = await out.getOutreachSettings(db);
    const senders = await out.marketSenders(deps, settings);
    const mailboxes = (await db.query('SELECT id, email AS from_email, from_name, status, last_error, verified_at, created_at FROM mailboxes ORDER BY created_at')).rows;
    const emails = new Map((await db.query('SELECT * FROM emails')).rows.map(e => [e.channel_id, e]));
    const declines = require('../decline-review').list(db);
    const corrections = new Map(declines.filter(d=>!d.reply_id && d.corrected_intent).map(d=>[d.email_id,d]));
    // A draft to an address that already has an email sent is never sent: say so on the page.
    const sentTo = await out.sentAddresses(db);
    const gates = eligibility(db);
    const items = (await priority.rankLive(db, await listCandidates(db))).map(row => {
      const item = itemOf(row, emails.get(row.id));
      const correction = corrections.get(item.contact?.id);
      if (correction) item.contact.reply_analysis = {...item.contact.reply_analysis,
        intent:correction.corrected_intent,summary_zh:correction.rationale};
      item.creator_hold = gates.get(row.id).block;
      if (item.creator_hold) item.draft_issues.push('creator_hold');
      if (item.contact?.status === 'draft') item.draft_issues = [...item.draft_issues, ...out.draftBlocks(settings, { country: row.country, body: item.contact.body, approved_at: item.draft_approved_at, to_email: item.contact.to_email, manual_email: row.manual_email })];
      const at = item.contact?.status === 'draft' ? sentTo.get(String(item.contact.to_email || '').trim().toLowerCase()) : undefined;
      if (at !== undefined) Object.assign(item, { draft_issues: [...item.draft_issues, 'already_emailed'], already_emailed_at: at });
      return item;
    });
    const st = (list) => items.filter(i => list.includes(i.contact?.status)).length;
    const stats = {
      total: items.length,
      with_email: items.filter(i => i.email).length,
      need_manual: items.filter(i => !i.email && i.contacts_checked).length,
      unchecked: items.filter(i => !i.contacts_checked).length,
      to_draft: items.filter(i => !i.creator_hold && i.email && !i.contact && i.draft_status !== 'pending' && o.marketOf(i.country)).length,
      drafting: items.filter(i => i.draft_status === 'pending').length,
      drafts: st(['draft']),
      scheduled: st(QUEUED),
      sent: st(SENT),
      replied: st(['replied']),
      failed: st(['failed']),
      needs_check: st(['needs_check']),
    };
    return {
      settings,
      env_sender: mailer.envSender(),
      mailboxes,
      market_senders: senders.markets,
      today: await out.sendsTodayBySender(db),
      // Reply reading: on or off, and inboxes over 24 hours without a full pass.
      reply_sync: await syncHealth(deps),
      reply_sources: await sourceSummary(db),
      contact_preferences:require('../contact-preferences').list(db),
      decline_reviews: declines,
      business_contacts: require('../business-contacts').groups(db),
      backup_contacts: require('../business-contacts').backups(db),
      items,
      stats,
    };
  }));

  r.put('/settings', handle(async (req) => {
    const b = req.body || {};
    const before = await out.getOutreachSettings(db);
    const patch = {};
    if (b.brief && typeof b.brief === 'object') patch.brief = o.cleanBrief(b.brief);
    if (b.contacts_by_market && typeof b.contacts_by_market === 'object') patch.contacts_by_market = o.cleanContacts({ ...before.contacts_by_market, ...b.contacts_by_market });
    // Per market only: one switch for all would cover markets nobody meant.
    if (b.require_review !== undefined || b.auto_send !== undefined) throw fail('PER_MARKET_ONLY', 'Use auto_send_by_market / require_review_by_market; reload the page');
    for (const k of ['require_review_by_market', 'auto_send_by_market']) {
      if (b[k] && typeof b[k] === 'object') patch[k] = { ...before[k], ...Object.fromEntries(o.MARKETS.filter(m => typeof b[k][m] === 'boolean').map(m => [m, b[k][m]])) };
    }
    if (b.daily_cap !== undefined) patch.daily_cap = b.daily_cap;
    if (b.batch_size !== undefined) patch.batch_size = b.batch_size;
    if (Array.isArray(b.send_markets)) {
      patch.send_markets = o.MARKETS.filter(m => b.send_markets.includes(m));
      // A person switched the market on again: the bounce notice has done its work.
      patch.auto_paused = Object.fromEntries(Object.entries(before.auto_paused).filter(([m]) => !patch.send_markets.includes(m)));
    }
    let changed = [];
    if (b.sender_by_market && typeof b.sender_by_market === 'object') {
      const next = o.cleanSenderMap({ ...before.sender_by_market, ...b.sender_by_market });
      for (const m of o.MARKETS) {
        const v = next[m];
        if (v === 'env' && !mailer.envSender().configured) throw fail('NO_SENDER', 'No .env Gmail configured');
        if (v && v !== 'env' && !(await db.queryOne('SELECT id FROM mailboxes WHERE id = ?', [v]))) throw fail('MAILBOX_NOT_FOUND', `Gmail not found for ${m}`, 404);
      }
      if (o.duplicateSenders(next).length) throw fail('SENDER_TAKEN', 'A Gmail can send for one country only', 409);
      patch.sender_by_market = next;
      changed = o.MARKETS.filter(m => before.sender_by_market[m] !== next[m]);
    }
    const saved = await out.saveOutreachSettings(db, patch);

    // Queued emails of a market that was paused, or whose Gmail changed, go
    // back to draft; the changed ones are planned again under the new Gmail.
    const paused = before.send_markets.filter(m => !saved.send_markets.includes(m));
    // So do those of a market that now asks for a review; the reviewed ones are planned again.
    const nowReviewed = o.MARKETS.filter(m => saved.require_review_by_market[m] && !before.require_review_by_market[m]);
    const affected = [...new Set([...paused, ...changed, ...nowReviewed])];
    let replanned = 0;
    if (affected.length) {
      const ids = await out.unscheduleMarkets(db, affected);
      if (ids.length) replanned = (await out.scheduleOutreach(deps, ids)).length;
    }
    return { ...saved, replanned };
  }));

  // AI-write first emails (all channels that can have one, or the ids given).
  r.post('/drafts', handle(async (req) => {
    if (!llm.isConfigured()) throw fail('LLM_NOT_CONFIGURED', 'No LLM configured');
    const ids = Array.isArray(req.body?.channel_ids) ? req.body.channel_ids.map(String) : null;
    const rows = await draftable(ids, { regenerate: !!req.body?.regenerate });
    if (!rows.length) return { queued: 0 };
    await out.markDrafting(db, rows.map(x => x.id));
    tasks.run('drafts', () => out.draftOutreach(deps, rows));
    return { queued: rows.length };
  }));

  // A person edited the draft: it is no longer held back by the checks, and counts as reviewed.
  r.patch('/emails/:id', handle(async (req) => {
    const subject = String(req.body?.subject || '').trim();
    const body = String(req.body?.body || '').trim();
    if (!subject || !body) throw fail('BAD_DRAFT', 'subject and body are required');
    const res = await db.exec(
      "UPDATE emails SET subject = ?, body = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
      [subject.slice(0, 200), body.slice(0, 5000), nowIso(), req.params.id]
    );
    if (!res.changes) throw fail('NOT_DRAFT', 'Only drafts can be edited', 409);
    await db.exec("UPDATE drafts SET issues = '[]', approved_at = ? WHERE channel_id = (SELECT channel_id FROM emails WHERE id = ?)", [nowIso(), req.params.id]);
    return { ok: true };
  }));

  // A person read the draft and marks it as fine to send (or takes that back). Sends nothing.
  r.put('/emails/:id/review', handle(async (req) => {
    if (typeof req.body?.approved !== 'boolean') throw fail('BAD_REVIEW', 'approved (boolean) required');
    const e = await db.queryOne("SELECT channel_id FROM emails WHERE id = ? AND status = 'draft'", [req.params.id]);
    if (!e) throw fail('NOT_DRAFT', 'Only drafts can be reviewed', 409);
    const at = req.body.approved ? nowIso() : null;
    await out.setDraftState(db, e.channel_id, { approved_at: at });
    return { id: req.params.id, approved_at: at };
  }));

  // What went out per day: channel, subject, first two sentences.
  r.get('/daily-summary', handle(async () => ({ days: await out.dailySummaries(db) })));

  // A person looked in Gmail's Sent for an email whose sending was cut off:
  // it went out (sent), or it did not (back to draft, not queued by itself).
  r.put('/emails/:id/checked', handle(async (req) => {
    if (typeof req.body?.sent !== 'boolean') throw fail('BAD_CHECK', 'sent (boolean) required');
    const res = await db.exec(req.body.sent
      ? "UPDATE emails SET status = 'sent', sent_at = COALESCE(sent_at, last_attempt_at), error = NULL, updated_at = ? WHERE id = ? AND status = 'needs_check'"
      : "UPDATE emails SET status = 'draft', scheduled_at = NULL, attempts = 0, error = NULL, updated_at = ? WHERE id = ? AND status = 'needs_check'",
    [nowIso(), req.params.id]);
    if (!res.changes) throw fail('NOT_WAITING', 'This email is not waiting for a check', 409);
    return { id: req.params.id, status: req.body.sent ? 'sent' : 'draft' };
  }));

  // The operator approves a batch (the first one after reading it) and may
  // switch on auto-send for what is drafted afterwards in the markets just sent.
  r.post('/send', handle(async (req) => {
    const settings = await out.getOutreachSettings(db);
    if (!(await out.marketSenders(deps, settings)).any) throw fail('NO_SENDER', 'No country has a sending Gmail yet');
    const ids = Array.isArray(req.body?.email_ids) ? req.body.email_ids.map(String).slice(0, 500) : [];
    if (!ids.length) throw fail('NO_EMAILS', 'email_ids required');
    const scheduled = await out.scheduleOutreach(deps, ids, { limit: settings.batch_size });
    const patch = { first_batch_sent: true };
    const skipped = scheduled.skipped || [];
    if (req.body?.enable_auto === true && scheduled.length) {
      const sentNow = (await db.query(`SELECT DISTINCT c.country FROM emails e JOIN channels c ON c.id = e.channel_id WHERE e.id IN (${inList(scheduled)})`, scheduled.map(x => x.email_id))).rows.map(x => o.marketOf(x.country));
      patch.auto_send_by_market = { ...settings.auto_send_by_market, ...Object.fromEntries(sentNow.map(m => [m, true])) };
    }
    return {
      scheduled: scheduled.length,
      skipped_duplicates: skipped.length,
      skipped,
      first_at: scheduled[0]?.at || null,
      last_at: scheduled[scheduled.length - 1]?.at || null,
      settings: await out.saveOutreachSettings(db, patch),
    };
  }));

  // The email exactly as it went out.
  r.get('/emails/:id', handle(async (req) => {
    const e = await db.queryOne('SELECT id, to_email, subject, body, status, sent_at FROM emails WHERE id = ?', [req.params.id]);
    if (!e) throw fail('EMAIL_NOT_FOUND', 'Email not found', 404);
    return e;
  }));

  // Stages after the email: the creator reached us on chat ("contacted"),
  // then the deal was agreed ("cooperated"). Cooperated implies contacted;
  // un-ticking contacted clears both.
  r.put('/emails/:id/stage', handle(async (req) => {
    const { contacted, cooperated } = req.body || {};
    if (typeof contacted !== 'boolean' && typeof cooperated !== 'boolean') throw fail('BAD_STAGE', 'contacted or cooperated (boolean) required');
    const e = await db.queryOne('SELECT id, contacted_at, cooperated_at FROM emails WHERE id = ?', [req.params.id]);
    if (!e) throw fail('EMAIL_NOT_FOUND', 'Email not found', 404);
    const now = nowIso();
    let contactedAt = e.contacted_at || null;
    let cooperatedAt = e.cooperated_at || null;
    if (contacted === true) contactedAt = contactedAt || now;
    if (contacted === false) { contactedAt = null; cooperatedAt = null; }
    if (cooperated === true) { cooperatedAt = cooperatedAt || now; contactedAt = contactedAt || now; }
    if (cooperated === false) cooperatedAt = null;
    await db.exec('UPDATE emails SET contacted_at = ?, cooperated_at = ?, updated_at = ? WHERE id = ?', [contactedAt, cooperatedAt, now, e.id]);
    return { id: e.id, contacted_at: contactedAt, cooperated_at: cooperatedAt };
  }));

  // Read the inboxes now instead of waiting for the next tick.
  r.post('/contact-identities',handle(async req=>{
    await db.transaction(tx=>require('../contact-preferences').link(tx,req.body || {}));
    return {ok:true};
  }));
  r.post('/replies/:id/review', handle(async req => {
    await db.transaction(async tx=>require('../decline-review').review(tx,req.params.id,req.body || {}));
    return {ok:true};
  }));
  r.post('/replies/sync', handle(async () => {
    const res = await (deps.syncReplies || ((d) => syncReplies(d)))(deps);
    return { checked: res.checked, replies: res.replies, bounces: res.bounces,
      confirmed_sent: res.confirmed_sent || 0, errors: res.errors.map(x => x.error) };
  }));

  // After fixing a Gmail, put the failed (not bounced) emails back on the schedule.
  r.post('/retry-failed', handle(async () => {
    const settings = await out.getOutreachSettings(db);
    if (!(await out.marketSenders(deps, settings)).any) throw fail('NO_SENDER', 'No country has a sending Gmail yet');
    const ids = (await db.query(
      "SELECT id FROM emails WHERE status = 'failed' AND sent_at IS NULL AND (error IS NULL OR error NOT LIKE 'Bounced%')"
    )).rows.map(x => x.id);
    if (!ids.length) return { scheduled: 0 };
    await db.exec(`UPDATE emails SET status = 'draft', error = NULL, attempts = 0 WHERE id IN (${inList(ids)})`, ids);
    const scheduled = await out.scheduleOutreach(deps, ids);
    return { scheduled: scheduled.length, first_at: scheduled[0]?.at || null, last_at: scheduled[scheduled.length - 1]?.at || null };
  }));

  // Find contacts for channels that have none yet (~1 quota unit each, no LLM).
  r.post('/contacts', handle(async (req) => {
    const ids = Array.isArray(req.body?.channel_ids) ? req.body.channel_ids.map(String) : null;
    const rows = (ids ? await candidatesByIds(db, ids) : await listCandidates(db, 'contacts IS NULL AND youtube_id IS NOT NULL')).slice(0, 200);
    if (!rows.length) return { checked: 0, found: 0 };
    const { evidence } = await deps.enrich(rows);
    const after = await candidatesByIds(db, Object.keys(evidence));
    return { checked: Object.keys(evidence).length, found: after.filter(x => x.primary_channel && x.primary_channel !== 'none').length };
  }));

  // An email the operator found by hand (YouTube About page). With
  // auto-send on, it is drafted and scheduled right away.
  r.post('/contacts/confirm',handle(async req=>{
    await db.transaction(async tx=>require('../business-contacts').confirm(tx,req.body || {}));
    return {ok:true};
  }));
  r.post('/channels/:id/backup',handle(async req=>{
    const hold=blocked(db,req.params.id);
    if (hold) throw fail('HELD','Resolve the current creator hold first');
    const result=require('../business-contacts').backup(db,req.params.id);
    return {ok:true,...result};
  }));
  r.post('/channels/:id/manual-email', handle(async (req) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!EMAIL_SHAPE.test(email)) throw fail('BAD_EMAIL', 'Not an email address');
    const [row] = await candidatesByIds(db, [req.params.id]);
    if (!row) throw fail('CHANNEL_NOT_FOUND', 'Channel not found', 404);
    await db.exec('UPDATE channels SET manual_email = ?, updated_at = ? WHERE id = ?', [email, nowIso(), row.id]);
    if (row.email_id && row.email_status === 'draft') await db.exec('UPDATE emails SET to_email = ? WHERE id = ?', [email, row.email_id]);
    const settings = await out.getOutreachSettings(db);
    let drafting = false;
    if (!blocked(db, row.id) && settings.auto_send_by_market[o.marketOf(row.country)] && llm.isConfigured() && !row.email_id && o.marketOf(row.country)) {
      await out.markDrafting(db, [row.id]);
      tasks.run('manual-email draft', () => out.draftOutreach(deps, [{ ...row, manual_email: email }]));
      drafting = true;
    }
    return { ok: true, email, drafting };
  }));

  // ---- Sending Gmails -----------------------------------------------------

  // Log in before saving, so a typo never becomes a country's sender. Saved
  // only; it sends once it is assigned to a country.
  r.post('/mailboxes', handle(async (req) => {
    // The demo is meant to be opened by anyone, so it never logs in to a
    // real Gmail with a password someone typed into it.
    if (config?.demo) throw fail('DEMO_NO_MAILBOX', 'The demo does not log in to real Gmail accounts');
    if (!secrets.usable) throw fail('NO_ENCRYPTION_KEY', 'Set MAILBOX_ENCRYPTION_KEY first');
    const email = String(req.body?.email || '').trim().toLowerCase();
    const pass = String(req.body?.app_password || '').replace(/\s+/g, '');
    const fromName = String(req.body?.from_name || '').trim().slice(0, 100) || null;
    if (!EMAIL_SHAPE.test(email)) throw fail('BAD_EMAIL', 'Not an email address');
    if (pass.length < 8) throw fail('BAD_PASSWORD', 'App password missing');
    const check = await mailer.verifyLogin({ user: email, pass });
    if (!check.ok) throw fail('LOGIN_FAILED', check.error || 'Gmail rejected the login');
    const creds = secrets.encrypt({ user: email, pass });
    const existing = await db.queryOne('SELECT id FROM mailboxes WHERE email = ?', [email]);
    const id = existing?.id || newId();
    if (existing) {
      await db.exec("UPDATE mailboxes SET credentials = ?, from_name = COALESCE(?, from_name), status = 'active', last_error = NULL, verified_at = ? WHERE id = ?",
        [creds, fromName, nowIso(), id]);
    } else {
      await db.exec("INSERT INTO mailboxes (id, email, from_name, credentials, status, verified_at, created_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
        [id, email, fromName, creds, nowIso(), nowIso()]);
    }
    return { ok: true, id, from: email };
  }));

  // Removing a Gmail stops its country from sending; its queue goes back to draft.
  r.delete('/mailboxes/:id', handle(async (req) => {
    const mb = await db.queryOne('SELECT id FROM mailboxes WHERE id = ?', [req.params.id]);
    if (!mb) throw fail('MAILBOX_NOT_FOUND', 'Gmail not found', 404);
    const settings = await out.getOutreachSettings(db);
    const map = { ...settings.sender_by_market };
    for (const m of o.MARKETS) if (map[m] === mb.id) map[m] = null;
    await out.saveOutreachSettings(db, { sender_by_market: map });
    await db.exec("UPDATE emails SET status = 'draft', scheduled_at = NULL WHERE status = 'scheduled' AND sender_key = ?", [mb.id]);
    await db.exec('DELETE FROM mailboxes WHERE id = ?', [mb.id]);
    return { ok: true };
  }));

  // A test email from one Gmail to itself, showing what a creator receives.
  r.post('/mailboxes/test', handle(async (req) => {
    const key = req.body?.key ? String(req.body.key) : null;
    if (!key) throw fail('NO_SENDER', 'Which Gmail? (key)');
    const sender = await mailer.resolve(key);
    const settings = await out.getOutreachSettings(db);
    const sample = await db.queryOne('SELECT subject, body FROM emails WHERE body IS NOT NULL ORDER BY created_at DESC LIMIT 1');
    const subject = `[TEST] ${sample?.subject || `${settings.brief.app_name} outreach test`}`;
    const text = sample?.body
      ? `This is a test from KOL Agent. Creators receive the text below the line.\n\n----------\n\n${sample.body}`
      : 'This is a test from KOL Agent. If you can read this, sending works.';
    try {
      await mailer.send({ senderKey: key, to: sender.from, subject, text });
      if (key !== 'env') await db.exec('UPDATE mailboxes SET last_error = NULL, verified_at = ? WHERE id = ?', [nowIso(), key]);
      return { ok: true, to: sender.from };
    } catch (e) {
      if (key !== 'env') await db.exec('UPDATE mailboxes SET last_error = ? WHERE id = ?', [String(e.message).slice(0, 300), key]);
      throw fail('SEND_FAILED', e.message, 502);
    }
  }));

  return r;
};
