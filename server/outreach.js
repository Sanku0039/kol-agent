/**
 * Outreach around the pure rules in outreach-email.js: where a channel's
 * contacts are kept, which address we write to, AI drafting, and putting
 * approved drafts on the send schedule under each country's own Gmail.
 *
 * Flow: draft (AI) → the operator checks the first batch → after that, new
 * drafts are scheduled automatically. A draft the checks flagged always
 * waits for a person. Sends are spread under a daily cap per Gmail.
 */
const o = require('./outreach-email');
const priority = require('./priority');
const { mapLimit } = require('./llm-fit-review');
const { extractContacts, isGenericEmail, isTypoEmail } = require('./contact-extract');
const { getSetting, patchSetting } = require('./settings');
const { listCandidates } = require('./channels');
const { completeFor } = require('./channel-work');
const { inList } = require('./db');
const { newId, nowIso, parseJson } = require('./util');

const { eligibility } = require('./eligibility');
const DRAFT_CONCURRENCY = 4;

// This many bounced emails of one market in one UTC day stop its sending.
const BOUNCES_TO_PAUSE = 2;

function cleanAutoPaused(raw) {
  const out = {};
  for (const m of o.MARKETS) {
    const p = raw && typeof raw === 'object' ? raw[m] : null;
    if (p && typeof p === 'object' && p.day) out[m] = { at: p.at || null, day: String(p.day), count: Number(p.count) || 0, names: (Array.isArray(p.names) ? p.names : []).map(String).slice(0, 10) };
  }
  return out;
}

/**
 * One switch per market. Before, each was one switch for all of them: an old
 * value counts for the markets that were sending under it, and the others
 * get the careful position, so switching one on later sends nothing unseen.
 */
function marketSwitch(byMarket, old, careful, sending) {
  const given = byMarket && typeof byMarket === 'object' ? byMarket : null;
  return Object.fromEntries(o.MARKETS.map(m => [m,
    given ? (typeof given[m] === 'boolean' ? given[m] : careful)
      : typeof old === 'boolean' ? (sending.includes(m) ? old : careful)
        : false]));
}

function cleanOutreachSettings(raw = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const sending = Array.isArray(s.send_markets) ? o.MARKETS.filter(m => s.send_markets.includes(m)) : [...o.MARKETS];
  return {
    brief: o.cleanBrief(s.brief),
    // A market's own contact (name, title, WhatsApp, Telegram, From name); null = the one in the brief.
    contacts_by_market: o.cleanContacts(s.contacts_by_market),
    // { IN: true }: a draft of this market is only sent after a person marked it as reviewed.
    require_review_by_market: marketSwitch(s.require_review_by_market, s.require_review, true, sending),
    // { IN: true }: new clean drafts of this market go on the schedule by themselves.
    auto_send_by_market: marketSwitch(s.auto_send_by_market, s.auto_send, false, sending),
    daily_cap: Math.max(1, Math.min(200, parseInt(s.daily_cap, 10) || 40)),
    // How many the "send" button releases at a time, per Gmail.
    batch_size: Math.max(1, Math.min(50, parseInt(s.batch_size, 10) || 5)),
    // Paused markets keep their drafts; nothing of theirs is sent.
    send_markets: sending,
    first_batch_sent: !!s.first_batch_sent,
    // Markets the bounce rule switched off: { IN: { at, day, count, names } }. Gone once a person switches the market on again.
    auto_paused: cleanAutoPaused(s.auto_paused),
    // Each country's Gmail: a mailbox id or 'env'. null = that country does not send.
    sender_by_market: o.cleanSenderMap(s.sender_by_market),
  };
}

async function getOutreachSettings(db) {
  return cleanOutreachSettings(await getSetting(db, 'outreach', {}));
}

async function saveOutreachSettings(db, patch) {
  const raw = await getSetting(db, 'outreach', {});
  const keep = {};
  // Still the old switch for all markets: settle what it means per market
  // now, before send_markets changes. The old one is left in the careful
  // position, for code from before this change.
  for (const [k, careful] of [['auto_send', false], ['require_review', true]]) {
    if (typeof raw?.[k] !== 'boolean' || raw[`${k}_by_market`]) continue;
    keep[`${k}_by_market`] = cleanOutreachSettings(raw)[`${k}_by_market`];
    keep[k] = careful;
  }
  await patchSetting(db, 'outreach', { ...keep, ...patch });
  return getOutreachSettings(db);
}

/** Store contacts found in a channel's public text. */
async function saveContacts(db, channelId, ev) {
  const contacts = extractContacts([
    { where: 'about', text: ev.about },
    ...(ev.videoDescriptions || []).map(text => ({ where: 'video', text })),
  ]);
  await db.exec(
    `INSERT INTO channel_contacts (channel_id, data, primary_channel, checked_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET data = excluded.data, primary_channel = excluded.primary_channel, checked_at = excluded.checked_at`,
    [channelId, JSON.stringify(contacts), contacts.primary.channel, nowIso()]
  );
  return contacts;
}

/**
 * The address we would write to: one the operator typed, else the first public
 * one that is the creator's own. A shared mailbox (info@, support@…) is not,
 * and one with a misspelt mail service (gmail.co) waits for a person.
 */
function outreachEmailOf(row) {
  if (row.manual_email) return { email: row.manual_email, source: 'manual' };
  const c = typeof row.contacts === 'string' ? parseJson(row.contacts, null) : row.contacts;
  const e = c?.emails?.find(x => !isGenericEmail(x.value) && !isTypoEmail(x.value))?.value;
  return e ? { email: e, source: 'public' } : { email: null, source: null };
}

/** The address with a misspelt mail service, when that is all that was found. */
function typoEmailOf(row) {
  if (outreachEmailOf(row).email) return null;
  const c = typeof row.contacts === 'string' ? parseJson(row.contacts, null) : row.contacts;
  // Contacts stored before this check have it among the others.
  return [...(c?.typo_emails || []), ...(c?.emails || [])].find(x => isTypoEmail(x.value))?.value || null;
}

/**
 * Which Gmail sends for each market. A market without one does not send;
 * it never borrows another country's account.
 */
async function marketSenders({ db, mailer }, settings) {
  const mbs = (await db.query('SELECT id, email, status FROM mailboxes')).rows;
  const env = mailer.envSender();
  const describe = (key) => {
    if (!key) return { key: null, from: null, configured: false };
    if (key === 'env') return { key, from: env.from, configured: env.configured };
    const m = mbs.find(x => x.id === key);
    return { key, from: m?.email || null, configured: m?.status === 'active' };
  };
  const markets = {};
  for (const m of o.MARKETS) markets[m] = describe(settings.sender_by_market[m]);
  return { markets, describe, any: Object.values(markets).some(x => x.configured) };
}

const todayUtc = (now = new Date()) => now.toISOString().slice(0, 10);

/** Emails that count against a day's cap: queued, going out, or sent since `day`. */
async function bookedSince(db, day) {
  return (await db.query(
    `SELECT id, sender_key, status, scheduled_at, sent_at FROM emails
     WHERE status IN ('scheduled', 'sending') OR sent_at >= ?
     UNION ALL
     -- May have gone out: counts toward the cap of the day it was tried.
     SELECT id, sender_key, status, scheduled_at, last_attempt_at AS sent_at FROM emails WHERE status = 'needs_check' AND last_attempt_at >= ?
     UNION ALL SELECT 'archive-'||id,sender_key,'sent',NULL,COALESCE(sent_at,last_attempt_at)
       FROM outreach_delivery_history WHERE COALESCE(sent_at,last_attempt_at)>=?`,
    [day, day, day]
  )).rows;
}

/** How many of one Gmail's emails count on a UTC day, as planSendTimes asks for it. */
const usedOnFor = (booked, key, today) => (dayStartIso) => {
  const d = dayStartIso.slice(0, 10);
  return booked.filter(b => {
    if (b.sender_key !== key) return false;
    if (b.status === 'scheduled') return o.utcDay(b.scheduled_at) === d;
    if (b.status === 'sending') return d === today;
    return o.utcDay(b.sent_at) === d;
  }).length;
};

/**
 * New times for queued emails that missed theirs (the server was off) or
 * whose Gmail has used up today: from now on, within the cap, behind what is
 * already planned for a day.
 */
async function replanSends(db, rows, { now, settings }) {
  const today = todayUtc(now);
  const moving = new Set(rows.map(r => r.id));
  const booked = (await bookedSince(db, today)).filter(b => !moving.has(b.id));
  for (const key of new Set(rows.map(r => r.sender_key))) {
    const mine = rows.filter(r => r.sender_key === key);
    const times = o.planSendTimes(mine.length, { now, dailyCap: settings.daily_cap, usedOn: usedOnFor(booked, key, today) });
    for (const [i, r] of mine.entries()) {
      await db.exec("UPDATE emails SET scheduled_at = ?, updated_at = ? WHERE id = ? AND status = 'scheduled'", [times[i], nowIso(), r.id]);
    }
  }
}

/** One Gmail right now: emails that count as sent today, and when it last tried one. */
async function senderState(db, key, now) {
  const today = todayUtc(now);
  const gone = (await bookedSince(db, today)).filter(b => b.status !== 'scheduled');
  const last = (await db.queryOne(`SELECT MAX(last_attempt_at) at FROM (
    SELECT last_attempt_at FROM emails WHERE sender_key=?
    UNION ALL SELECT last_attempt_at FROM outreach_delivery_history WHERE sender_key=?)`,[key,key])).at;
  const slot=await db.queryOne('SELECT day,claimed,last_claim_at FROM sender_slots WHERE sender_key=?',[key]);
  return {
    sentToday: Math.max(usedOnFor(gone,key,today)(today),slot?.day===today ? slot.claimed : 0),
    lastAt: Math.max(last ? Date.parse(last) : 0,slot ? Date.parse(slot.last_claim_at) : 0) || null,
  };
}

/** Sent / queued today per Gmail (UTC day, the day the cap counts). */
async function sendsTodayBySender(db, now = new Date()) {
  const today = todayUtc(now);
  const by = {};
  for (const r of await bookedSince(db, today)) {
    const g = by[r.sender_key || 'none'] || (by[r.sender_key || 'none'] = { sent: 0, queued: 0 });
    if (r.sent_at && o.utcDay(r.sent_at) === today) g.sent++;
    else if ((r.status === 'scheduled' && o.utcDay(r.scheduled_at) === today) || r.status === 'sending') g.queued++;
  }
  return by;
}

async function outreachToday(db, now = new Date()) {
  const by = await sendsTodayBySender(db, now);
  return Object.values(by).reduce((a, g) => ({ sent: a.sent + g.sent, queued: a.queued + g.queued }), { sent: 0, queued: 0 });
}

const addr = (s) => String(s || '').trim().toLowerCase();

/**
 * Addresses that already have an email sent (sent, replied, or possibly sent:
 * needs_check): lower-cased address → the first sent_at. Such an address is never emailed
 * again, whichever channel the new draft belongs to.
 */
async function sentAddresses(db) {
  const rows = (await db.query(
    `SELECT lower(trim(to_email)) AS addr, MIN(COALESCE(sent_at, last_attempt_at)) AS sent_at FROM emails
     WHERE to_email IS NOT NULL AND (sent_at IS NOT NULL OR status IN ('sent', 'replied', 'needs_check'))
     GROUP BY lower(trim(to_email))
     UNION ALL SELECT lower(trim(to_email)),COALESCE(sent_at,last_attempt_at) FROM outreach_delivery_history`
  )).rows;
  return new Map(rows.map(r => [r.addr, r.sent_at]));
}

/** Why this draft may not be sent yet, beyond the checks stored with it. */
function draftBlocks(settings, { country, body, approved_at, to_email, manual_email }) {
  return [
    // An address the operator typed in is their decision.
    ...(addr(to_email) === addr(manual_email) ? [] : isTypoEmail(to_email) ? ['typo_email'] : isGenericEmail(to_email) ? ['generic_email'] : []),
    ...(o.wrongContact(body, settings.brief, settings.contacts_by_market, o.marketOf(country)) ? ['wrong_contact'] : []),
    ...(settings.require_review_by_market?.[o.marketOf(country)] && !approved_at ? ['not_reviewed'] : []),
  ];
}

/**
 * Put draft emails on the schedule, highest priority first, each under its
 * country's Gmail and that Gmail's daily cap. Flagged drafts, paused markets
 * and countries without a Gmail stay drafts. One email per address: a draft
 * to an address already sent to, or already on the schedule (or picked
 * earlier in this batch), is skipped and stays a draft. So is one that does
 * not carry its market's own contact, goes to a shared mailbox or a
 * misspelt address, or (require_review_by_market) is not reviewed.
 * @returns {Array<{email_id, at, sender}>} with .skipped: [{ email_id, reason }]
 */
async function scheduleOutreach(deps, emailIds, { limit, now = new Date() } = {}) {
  const { db } = deps;
  if (!emailIds.length) return [];
  const settings = await getOutreachSettings(db);
  const senders = await marketSenders(deps, settings);
  const today = todayUtc(now);
  const booked = await bookedSince(db, today);

  const drafts = (await listCandidates(db, `email_id IN (${inList(emailIds)}) AND email_status = 'draft'`, emailIds))
    .filter(r => !(r.draft_issues || []).length);
  const sent = await sentAddresses(db);
  const bodies = new Map((await db.query(`SELECT id, body FROM emails WHERE id IN (${inList(emailIds)})`, emailIds)).rows.map(r => [r.id, r.body]));
  const taken = new Set((await db.query("SELECT to_email FROM emails WHERE status IN ('scheduled', 'sending')")).rows.map(r => addr(r.to_email)));
  const takenChannels=new Set((await db.query(`SELECT COALESCE(NULLIF(c.youtube_id,''),c.id) identity
    FROM emails e JOIN channels c ON c.id=e.channel_id
    WHERE e.status IN ('scheduled','sending','sent','replied','needs_check') OR e.sent_at IS NOT NULL`)).rows.map(row=>row.identity));
  const gates = eligibility(db, drafts.map(r => r.id));
  const skipped = [];
  const rows = [];
  for (const r of await priority.rankLive(db, drafts)) {
    const gate = gates.get(r.id).block;
    if (gate) { skipped.push({ email_id: r.email_id, reason: gate }); continue; }
    const a = addr(r.to_email);
    const blocks = draftBlocks(settings, { country: r.country, body: bodies.get(r.email_id), approved_at: r.draft_approved_at, to_email: r.to_email, manual_email: r.manual_email });
    if (blocks.length) { skipped.push({ email_id: r.email_id, reason: blocks[0] }); continue; }
    if (a && sent.has(a)) { skipped.push({ email_id: r.email_id, reason: 'already_emailed' }); continue; }
    if (a && taken.has(a)) { skipped.push({ email_id: r.email_id, reason: 'already_queued' }); continue; }
    const identity=r.youtube_id || r.id;
    if (takenChannels.has(identity)) { skipped.push({email_id:r.email_id,reason:'already_queued'});continue; }
    if (a) taken.add(a);
    takenChannels.add(identity);
    rows.push(r);
  }
  const { picked } = o.pickBatch(rows, { markets: settings.send_markets });
  const senderOf = (r) => {
    const ms = senders.markets[o.marketOf(r.country)];
    return ms && ms.configured ? ms.key : null;
  };
  const { groups } = o.groupBySender(picked, senderOf, { limit: limit || Infinity });

  const scheduled = [];
  for (const [key, group] of groups) {
    const times = o.planSendTimes(group.length, { now, dailyCap: settings.daily_cap, usedOn: usedOnFor(booked, key, today) });
    for (let i = 0; i < group.length; i++) {
      const res = await db.exec(
        `UPDATE emails SET status = 'scheduled', scheduled_at = ?, sender_key = ?, error = NULL, updated_at = ?
         WHERE id = ? AND status = 'draft'`,
        [times[i], key, nowIso(), group[i].email_id]
      );
      if (res.changes) scheduled.push({ email_id: group[i].email_id, at: times[i], sender: key });
    }
  }
  const result = scheduled.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  result.skipped = skipped;
  return result;
}

/** Queued emails of these markets go back to draft. Returns their ids. */
async function unscheduleMarkets(db, markets) {
  const ids = (await db.query(
    "SELECT e.id, c.country FROM emails e JOIN channels c ON c.id = e.channel_id WHERE e.status = 'scheduled'"
  )).rows.filter(x => markets.includes(o.marketOf(x.country))).map(x => x.id);
  if (ids.length) await db.exec(`UPDATE emails SET status = 'draft', scheduled_at = NULL WHERE status = 'scheduled' AND id IN (${inList(ids)})`, ids);
  return ids;
}

/**
 * Bounces hurt the sending Gmail, so a market with BOUNCES_TO_PAUSE bounced
 * emails in one UTC day is switched off and its queue goes back to draft.
 * Only a person switches it on again.
 * @param {Array<{market, day}>} hits  market and UTC day of bounces just recorded
 * @returns {string[]} markets switched off
 */
async function pauseForBounces(db, hits, { now = new Date() } = {}) {
  const off = [];
  for (const { market, day } of hits) {
    const settings = await getOutreachSettings(db);
    if (!settings.send_markets.includes(market)) continue;
    const names = (await db.query(
      `SELECT DISTINCT e.id, c.name FROM replies r JOIN emails e ON e.id = r.email_id JOIN channels c ON c.id = e.channel_id
       WHERE r.direction = 'bounce' AND c.country = ? AND substr(r.received_at, 1, 10) = ?`, [market, day]
    )).rows.map(r => r.name);
    if (names.length < BOUNCES_TO_PAUSE) continue;
    // Settings first: nothing new is queued while the old queue is cleared.
    await saveOutreachSettings(db, {
      send_markets: settings.send_markets.filter(m => m !== market),
      auto_paused: { ...settings.auto_paused, [market]: { at: now.toISOString(), day, count: names.length, names } },
    });
    await unscheduleMarkets(db, [market]);
    off.push(market);
  }
  return off;
}

/** Run the checks of today on drafts already written. Ones a person reviewed or edited are left alone. */
async function recheckDrafts(db, market) {
  const rows = (await listCandidates(db, "email_status = 'draft'")).filter(r => o.marketOf(r.country) === market && !r.draft_approved_at);
  const out = [];
  for (const r of rows) {
    const e = await db.queryOne('SELECT subject, body FROM emails WHERE id = ?', [r.email_id]);
    const main = o.splitBody(e.body)?.main ?? e.body;
    const issues = o.lintDraft({ subject: e.subject, body: main, whatsapp: r.whatsapp_draft }, { country: r.country, recent_titles: r.recent_titles || [] });
    out.push({ channel_id: r.id, email_id: r.email_id, name: r.channel_name, country: r.country, issues, text: `${e.subject}\n${main}\n${r.whatsapp_draft || ''}`, body: e.body, to_email: r.to_email, manual_email: r.manual_email, recent_titles: r.recent_titles || [] });
  }
  return out;
}

/**
 * What went out, per UTC day, newest first: channel, subject and the first
 * two sentences. `left` = emails still to go that day; 0 = the day is done.
 */
async function dailySummaries(db, { days = 7, now = new Date() } = {}) {
  const today = todayUtc(now);
  const from = o.utcDay(new Date(now.getTime() - (days - 1) * 86400000));
  const rows = (await db.query(
    `SELECT e.id, e.subject, e.body, e.status, e.error, COALESCE(e.sent_at, e.last_attempt_at) AS at, c.name, c.country, c.url
     FROM emails e JOIN channels c ON c.id = e.channel_id
     WHERE (e.sent_at >= ? OR (e.status = 'needs_check' AND e.last_attempt_at >= ?)) ORDER BY at`, [from, from]
  )).rows;
  const left = (await db.query("SELECT status, scheduled_at FROM emails WHERE status IN ('scheduled', 'sending')")).rows
    .filter(r => r.status === 'sending' || o.utcDay(r.scheduled_at) <= today).length;
  const byDay = new Map();
  for (const r of rows) {
    const day = o.utcDay(r.at);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push({ id: r.id, channel_name: r.name, channel_url: r.url, country: r.country, subject: r.subject, opening: o.openingOf(r.body), status: r.status, error: r.error, at: r.at });
  }
  return [...byDay].sort((a, b) => b[0].localeCompare(a[0])).map(([day, items]) => ({ day, left: day === today ? left : 0, items }));
}

async function setDraftState(db, channelId, fields) {
  const cur = await db.queryOne('SELECT channel_id FROM drafts WHERE channel_id = ?', [channelId]);
  const at = nowIso();
  if (!cur) {
    await db.exec(
      'INSERT INTO drafts (channel_id, status, issues, whatsapp, model, input_tokens, output_tokens, error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [channelId, fields.status, fields.issues ?? null, fields.whatsapp ?? null, fields.model ?? null,
        fields.input_tokens || 0, fields.output_tokens || 0, fields.error ?? null, at]
    );
    return;
  }
  const keys = Object.keys(fields);
  await db.exec(
    `UPDATE drafts SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE channel_id = ?`,
    [...keys.map(k => fields[k]), at, channelId]
  );
}

async function markDrafting(db, channelIds) {
  for (const id of channelIds) await setDraftState(db, id, { status: 'pending', error: null });
}

/**
 * AI-write the first email for each channel (rows from the candidates view).
 * @returns {{ drafted, flagged, errors, ready, scheduled, input_tokens, output_tokens, model }}
 */
async function draftOutreach(deps, rows) {
  const { db, llm } = deps;
  const settings = await getOutreachSettings(db);
  const gates = eligibility(db, rows.map(r => r.id));
  rows = await priority.rankLive(db, rows.filter(r => !gates.get(r.id)?.block));
  const ready = [];
  const usage = { drafted: 0, flagged: 0, errors: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, cost_usd: 0, model: null };
  await markDrafting(db, rows.map(r => r.id));
  await mapLimit(rows, DRAFT_CONCURRENCY, async (row) => {
    try {
      const { email } = outreachEmailOf(row);
      if (!email) throw new Error('no email');
      const r = await o.writeOutreach(row, o.briefForMarket(settings.brief, settings.contacts_by_market, o.marketOf(row.country)), { complete: completeFor(llm, 'draft') });
      usage.input_tokens += r.input_tokens || 0;
      usage.output_tokens += r.output_tokens || 0;
      usage.cache_hit_tokens += r.cache_hit_tokens || 0;
      usage.cost_usd += r.cost_usd ?? (llm?.costUsd ? llm.costUsd(r.model, r.input_tokens, r.output_tokens) : 0);
      usage.model = r.model || usage.model;

      const existing = await db.queryOne('SELECT id, status FROM emails WHERE channel_id = ?', [row.id]);
      let emailId = existing?.id;
      if (existing && existing.status === 'draft') {
        await db.exec('UPDATE emails SET to_email = ?, subject = ?, body = ?, updated_at = ? WHERE id = ?', [email, r.subject, r.body, nowIso(), existing.id]);
      } else if (!existing) {
        emailId = newId();
        await db.exec(
          "INSERT INTO emails (id, channel_id, to_email, subject, body, status, created_at) VALUES (?, ?, ?, ?, ?, 'draft', ?)",
          [emailId, row.id, email, r.subject, r.body, nowIso()]
        );
      } else {
        throw new Error(`already ${existing.status}`);
      }
      await setDraftState(db, row.id, {
        status: 'done', error: null, approved_at: null, issues: JSON.stringify(r.issues), whatsapp: r.whatsapp || null,
        model: r.model || null, input_tokens: r.input_tokens || 0, output_tokens: r.output_tokens || 0,
      });
      usage.drafted++;
      if (r.issues.length) usage.flagged++;
      else ready.push({ id: emailId, market: o.marketOf(row.country) });
    } catch (e) {
      usage.errors++;
      await setDraftState(db, row.id, { status: 'error', error: String(e.message || e).slice(0, 500) });
    }
  });
  // In a market with auto-send on, new clean drafts go straight on. Read
  // again: writing takes minutes, and it may have been switched off since.
  const { auto_send_by_market: auto } = await getOutreachSettings(db);
  const scheduled = await scheduleOutreach(deps, ready.filter(x => auto[x.market]).map(x => x.id));
  return { ...usage, ready: ready.length, scheduled: scheduled.length };
}

module.exports = {
  cleanOutreachSettings, getOutreachSettings, saveOutreachSettings, saveContacts, outreachEmailOf, typoEmailOf, marketSenders,
  replanSends, senderState, unscheduleMarkets, pauseForBounces, recheckDrafts, dailySummaries, sendsTodayBySender, outreachToday, scheduleOutreach, draftBlocks, sentAddresses, draftOutreach, markDrafting, setDraftState, todayUtc,
};
