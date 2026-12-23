// What must hold before emails go out without a person: no invented video
// titles, nothing sent twice after a crash, bounces stop a market, and a
// summary of what went out.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const { startTestApp, fakeYouTube, fakeLlm, testConfig } = require('./helpers');
const { openDb } = require('../db');
const { createQuota } = require('../youtube-quota');
const { createSecrets } = require('../secrets');
const { createMailer } = require('../mailer');
const { processDue, recoverStuck } = require('../send-queue');
const rs = require('../reply-sync');
const { isTypoEmail, extractContacts } = require('../contact-extract');
const { getSetting, patchSetting } = require('../settings');
const { candidatesByIds } = require('../channels');
const o = require('../outreach-email');
const out = require('../outreach');

const TITLES = ['Best Earning App 2026 | Live Payment Proof 🔥', 'How to Earn Money Online Without Investment', 'पैसे कैसे कमाए मोबाइल से'];
const WORDS = ' We make a simple task app and would like one dedicated video with our link in the description.'.repeat(3);
const lint = (quote, recent_titles) => o.lintDraft({ subject: 'A video idea', body: `Hi there, ${quote}${WORDS}`, whatsapp: '' }, { country: 'IN', recent_titles });

test('unverified_title: a quoted title must be one of the channel\'s own', () => {
  for (const ok of ['I liked "Best  earning APP 2026".', 'I liked “How to earn … without investment”.', "Your 'Live payment proof' part helped.", 'मुझे "पैसे कैसे कमाए" अच्छा लगा.', 'It\'s "free" and the creators\' tips help.']) assert.deepEqual(lint(ok, TITLES), [], ok);
  for (const bad of ['I liked "Earn daily with AI bots".', 'I liked ‘Top five apps of the year’.', 'I liked "Best Earning App 2026 for students".']) assert.deepEqual(lint(bad, TITLES), ['unverified_title'], bad);
  assert.deepEqual(lint('I liked "How to earn … live payment proof".', TITLES), ['unverified_title'], 'parts of two different titles');
  assert.deepEqual(lint('I liked "Best Earning App 2026".', []), ['unverified_title'], 'no titles known: none may be quoted');
  assert.deepEqual(lint('I liked your earning videos.', []), []);
});

test('unverified_title: a payment proof video nobody made, though it is not quoted', () => {
  const none = ['Best Earning App 2026', 'Refer and earn app'];
  for (const s of ['I liked your withdrawal proof video.', 'Your payment-proof videos stand out.']) {
    assert.deepEqual(lint(s, none), ['unverified_title'], s);
    assert.deepEqual(lint(s, TITLES), [], s);
    assert.deepEqual(lint(s, []), ['unverified_title'], s);
  }
  const { system } = o.buildMessages({ channel_name: 'x', country: 'IN' }, {});
  assert.doesNotMatch(system, /your withdrawal proof video/, 'the prompt gives no example to copy');
});

test('writeOutreach checks against the channel\'s titles, and a channel without any', async () => {
  const reply = JSON.stringify({ subject: 'A video idea', body: `Hi there, I liked "Earn daily with AI bots".${WORDS}`, whatsapp: 'Hi' });
  const complete = async () => ({ text: reply, usage: {}, model: 'm' });
  for (const recent_titles of [TITLES, null]) {
    const r = await o.writeOutreach({ channel_name: 'x', country: 'IN', recent_titles }, {}, { complete });
    assert.deepEqual(r.issues, ['unverified_title']);
  }
});

test('openingOf: two sentences, without greeting and signature', () => {
  const body = `Hi Tech Guru. 2M,\n\nI watched your v2.5 review. It was clear!\nA third one.\n\n${o.signature({ sender_title: 'Staff' })}\n\n${o.OPT_OUT}`;
  assert.equal(o.openingOf(body), 'I watched your v2.5 review. It was clear!');
});

let t; let db; let mails;
const CFG = { smtp: { host: 'smtp.gmail.com', port: 465, user: 'sender@example.com', pass: 'abcdabcdabcdabcd' }, replyInbox: { user: 'sender@example.com', pass: 'x' }, replySync: { enabled: true } };
before(async () => {
  db = openDb(':memory:');
  const quota = createQuota({ db });
  const config = testConfig(CFG);
  const secrets = createSecrets(config.mailboxKey);
  const mailer = createMailer({ config, db, secrets, log: { info() {}, warn() {} }, createTransport: () => ({ sendMail: async (m) => { mails.push(m); return { messageId: `<${mails.length}@test>` }; } }) });
  t = await startTestApp({ config, overrides: { db, quota, youtube: fakeYouTube([], { quota }), llm: fakeLlm(() => '{}'), mailer, secrets, refreshQueue:async()=>{} } });
});
after(async () => { await t.close(); });
beforeEach(async () => {
  mails = [];
  for (const tb of ['sender_slots','replies', 'drafts', 'emails', 'channels', 'settings']) await db.exec(`DELETE FROM ${tb}`);
  await out.saveOutreachSettings(db, { send_markets: ['IN', 'PK'], sender_by_market: { IN: 'env' }, auto_send_by_market: { IN: true } });
});
const add = async (id, { status = 'draft', country = 'IN', ...x } = {}) => {
  await db.exec('INSERT INTO channels (id, url, name, country, recent_titles, created_at) VALUES (?, ?, ?, ?, ?, ?)', [id, `u-${id}`, `Creator ${id}`, country, JSON.stringify(TITLES), '2026-12-01T00:00:00Z']);
  const e = { id: `e-${id}`, channel_id: id, to_email: `${id}@creators.test`, subject: `Idea for ${id}`, body: `Hi ${id}, First one. Second one. Third one.`, status, created_at: '2026-12-01T00:00:00Z', sender_key: 'env', ...x };
  await db.exec(`INSERT INTO emails (${Object.keys(e).join(',')}) VALUES (${Object.keys(e).map(() => '?').join(',')})`, Object.values(e));
  await db.exec("INSERT INTO drafts (channel_id, status, issues, updated_at) VALUES (?, 'done', '[]', '2026-12-01T00:00:00Z')", [id]);
};
const statusOf = async (id) => (await db.queryOne('SELECT status FROM emails WHERE id = ?', [`e-${id}`])).status;

const atMinute = n => new Date(Date.UTC(2026, 11, 11, 6, n));
const queueOne = () => add('a', { status: 'scheduled', scheduled_at: atMinute(0).toISOString() });

test('SMTP accepted but receipt write failed once: retry the local write only', async () => {
  await queueOne();
  let writes = 0;
  const flaky = { ...db, exec(sql, params) {
    if (sql.includes("SET status = 'sent'") && ++writes === 1) throw Error('database busy');
    return db.exec(sql, params);
  } };
  await processDue({ ...t.deps, db: flaky }, { now: atMinute(0) });
  await processDue(t.deps, { now: atMinute(11) });
  assert.equal(mails.length, 1);
  assert.equal(writes, 2);
  assert.deepEqual(await db.queryOne("SELECT status, attempts, smtp_message_id FROM emails WHERE id='e-a'"),
    { status: 'sent', attempts: 1, smtp_message_id: '<1@test>' });
});

test('persistent receipt write failure keeps the claim until recovery, without a second submission', async () => {
  await queueOne();
  db.raw.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE UPDATE OF status ON emails
    WHEN NEW.status='sent' BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  try {
    await assert.rejects(processDue(t.deps, { now: atMinute(0) }), /write failed/);
  } finally {
    db.raw.exec('DROP TRIGGER fail_receipt');
  }
  assert.equal(mails[0].messageId, require('../sent-check').attemptId(CFG.smtp.user, 'e-a', atMinute(0).toISOString()));
  for (const minute of [11, 16, 60]) {
    await recoverStuck(db, { now: atMinute(minute) });
    await processDue(t.deps, { now: atMinute(minute) });
    assert.equal(await statusOf('a'), minute < 15 ? 'sending' : 'needs_check');
    assert.equal(mails.length, 1);
  }
});

test('a disconnect without the SMTP result requires verification, even if labeled CONN', async () => {
  await queueOne();
  const mailer = { async send() { throw Object.assign(Error('connection closed'), { code: 'ESOCKET', command: 'CONN' }); } };
  const result = await processDue({ ...t.deps, mailer }, { now: atMinute(0) });
  assert.equal(result.held, 1);
  assert.equal(await statusOf('a'), 'needs_check');
  await processDue(t.deps, { now: atMinute(11) });
  assert.equal(mails.length, 0);
  assert.ok((await out.sentAddresses(db)).has('a@creators.test'));
});

test('an explicit temporary SMTP rejection still allows the scheduled retry', async () => {
  await queueOne();
  const mailer = { async send() { throw Object.assign(Error('try later'), { responseCode: 451, command: 'DATA' }); } };
  const result = await processDue({ ...t.deps, mailer, log: { warn() {} } }, { now: atMinute(0) });
  assert.equal(result.retried, 1);
  await processDue(t.deps, { now: atMinute(9) });
  assert.equal(mails.length, 0);
  await processDue(t.deps, { now: atMinute(10) });
  assert.equal(mails.length, 1);
  assert.equal(await statusOf('a'), 'sent');
});

test('a send cut off by a crash waits for a person and is never sent again by itself', async () => {
  const now = new Date('2026-12-11T06:00:00Z');
  await add('a', { status: 'sending', last_attempt_at: '2026-12-11T05:00:00.000Z', attempts: 1 });
  await add('b', { status: 'sending', last_attempt_at: '2026-12-11T05:55:00.000Z', attempts: 1 });
  await recoverStuck(db, { now });
  assert.deepEqual([await statusOf('a'), await statusOf('b')], ['needs_check', 'sending'], 'only after 15 minutes');
  await processDue(t.deps, { now: new Date('2026-12-12T06:00:00Z') });
  assert.equal(mails.length, 0);
  // It may have gone out: its address gets no second email, and it counts toward that day's cap.
  assert.ok((await out.sentAddresses(db)).has('a@creators.test'));
  assert.equal((await out.sendsTodayBySender(db, now)).env.sent, 1);
  const o1 = (await t.call('GET', '/outreach/overview')).body;
  assert.equal(o1.stats.needs_check, 1);
  assert.equal((await t.call('PUT', '/outreach/emails/e-b/checked', { sent: true })).status, 409);
  assert.equal((await t.call('PUT', '/outreach/emails/e-a/checked', { sent: true })).status, 200);
  const a = await db.queryOne("SELECT status, sent_at FROM emails WHERE id = 'e-a'");
  assert.deepEqual({ ...a }, { status: 'sent', sent_at: '2026-12-11T05:00:00.000Z' });
  await db.exec("UPDATE emails SET status = 'needs_check', sent_at = NULL WHERE id = 'e-a'");
  await t.call('PUT', '/outreach/emails/e-a/checked', { sent: false });
  assert.equal(await statusOf('a'), 'draft');
});

const sync = (messages, now) => rs.syncReplies({ db, config: testConfig(CFG), secrets: { decrypt: () => ({}) }, llm: null, now: new Date(now), log: { warn() {}, info() {} },
  openInbox: async () => ({ fetchSince: async () => messages, close: async () => {} }) });
const bounce = (id, date) => ({ messageId: `<b-${id}-${date}>`, from: 'mailer-daemon@googlemail.com', subject: 'Delivery Status Notification (Failure)', date, text: `Not delivered to ${id}@creators.test` });

test('two bounced emails of a market in one UTC day switch it off; its queue goes back to draft', async () => {
  for (const id of ['a', 'b', 'c']) await add(id, { status: 'sent', sent_at: '2026-12-10T05:00:00Z' });
  await add('q', { status: 'scheduled', scheduled_at: '2026-12-11T09:00:00Z' });
  await add('p', { status: 'scheduled', scheduled_at: '2026-12-11T09:00:00Z', country: 'PK' });
  const m1 = [bounce('a', '2026-12-10T23:50:00.000Z'), bounce('a', '2026-12-10T23:55:00.000Z'), bounce('b', '2026-12-11T00:10:00.000Z')];
  await sync(m1, '2026-12-11T00:20:00Z');
  assert.deepEqual((await out.getOutreachSettings(db)).send_markets, ['PK', 'IN'], 'one each day, and the same email twice, are not two');
  const r = await sync([...m1, bounce('c', '2026-12-11T01:00:00.000Z')], '2026-12-11T01:05:00Z');
  assert.deepEqual(r.paused, ['IN']);
  const s = await out.getOutreachSettings(db);
  assert.deepEqual(s.send_markets, ['PK']);
  assert.deepEqual({ ...s.auto_paused.IN, names: [...s.auto_paused.IN.names].sort() }, { at: '2026-12-11T01:05:00.000Z', day: '2026-12-11', count: 2, names: ['Creator b', 'Creator c'] });
  assert.deepEqual([await statusOf('q'), await statusOf('p'), await statusOf('a')], ['draft', 'scheduled', 'failed']);
  // Switched on by a person: the notice goes, and the same bounces do not switch it off again.
  const on = await t.call('PUT', '/outreach/settings', { send_markets: ['PK', 'IN'] });
  assert.deepEqual(on.body.auto_paused, {});
  await sync([...m1, bounce('c', '2026-12-11T01:00:00.000Z')], '2026-12-11T01:10:00Z');
  assert.deepEqual((await out.getOutreachSettings(db)).send_markets, ['PK', 'IN']);
});

test('a reply to an email of unclear status settles that it went out', async () => {
  await add('a', { status: 'needs_check', last_attempt_at: '2026-12-11T05:00:00.000Z' });
  await sync([{ messageId: '<r1>', from: 'a@creators.test', subject: 'Re', date: '2026-12-11T06:00:00.000Z', text: 'Yes' }], '2026-12-11T06:05:00Z');
  const e = await db.queryOne("SELECT status, sent_at FROM emails WHERE id = 'e-a'");
  assert.deepEqual({ ...e }, { status: 'replied', sent_at: '2026-12-11T05:00:00.000Z' });
});

test('the old switches for all markets count only for the markets sending under them', async () => {
  const old = { send_markets: ['IN'], auto_send: true, require_review: false };
  const want = [{ PK: false, IN: true, BD: false }, { PK: true, IN: false, BD: true }];
  const s = out.cleanOutreachSettings(old);
  assert.deepEqual([s.auto_send_by_market, s.require_review_by_market], want);
  // Switching a market on later must not hand it the old switch.
  await db.exec('DELETE FROM settings');
  await patchSetting(db, 'outreach', old);
  const after = (await t.call('PUT', '/outreach/settings', { send_markets: ['IN', 'PK'] })).body;
  assert.deepEqual([after.send_markets, after.auto_send_by_market, after.require_review_by_market], [['PK', 'IN'], ...want]);
  const raw = await getSetting(db, 'outreach');
  assert.deepEqual([raw.auto_send, raw.require_review], [false, true], 'code from before reads the careful position');
  // A new install: nothing goes out by itself.
  assert.deepEqual(out.cleanOutreachSettings({}).auto_send_by_market, { PK: false, IN: false, BD: false });
  for (const b of [{ auto_send: true }, { require_review: false }]) assert.equal((await t.call('PUT', '/outreach/settings', b)).body.code, 'PER_MARKET_ONLY');
});

test('new drafts go out by themselves only in the markets switched to that', async () => {
  const body = `Hi there, I appreciate the work you put into your channel.${WORDS}`;
  const llm = fakeLlm(() => JSON.stringify({ subject: 'A video idea', body, whatsapp: 'Hi' }));
  await out.saveOutreachSettings(db, { send_markets: ['IN', 'PK'], sender_by_market: { IN: 'env', PK: 'env' }, auto_send_by_market: { IN: true, PK: false }, require_review_by_market: { IN: false, PK: true } });
  for (const [id, country] of [['i', 'IN'], ['p', 'PK']]) {
    await add(id, { country });
    await db.exec('DELETE FROM emails WHERE channel_id = ?', [id]);
    await db.exec('UPDATE channels SET manual_email = ? WHERE id = ?', [`${id}@creators.test`, id]);
  }
  const r = await out.draftOutreach({ ...t.deps, llm }, await candidatesByIds(db, ['i', 'p']));
  assert.deepEqual([r.drafted, r.flagged, r.scheduled], [2, 0, 1]);
  const now = Object.fromEntries((await db.query('SELECT channel_id, status FROM emails')).rows.map(e => [e.channel_id, e.status]));
  assert.deepEqual(now, { i: 'scheduled', p: 'draft' });
  // Asked for by hand, the unreviewed Pakistan draft still waits.
  const pk = await db.queryOne("SELECT id FROM emails WHERE channel_id = 'p'");
  assert.deepEqual((await out.scheduleOutreach(t.deps, [pk.id])).skipped.map(x => x.reason), ['not_reviewed']);
  // India asks for a review from now on: what was queued unseen comes back.
  await t.call('PUT', '/outreach/settings', { require_review_by_market: { IN: true } });
  assert.equal((await db.queryOne("SELECT status FROM emails WHERE channel_id = 'i'")).status, 'draft');
});

test('a misspelt mail service is never written to or corrected; the operator decides', async () => {
  for (const e of ['a@gmail.co', 'a@gmial.com', 'a@gmai.com', 'a@gmail.con', 'a@gmail.in', 'a@yaho.com', 'a@hotmial.com', 'a@outlok.com', 'A@GMAIL.CO ']) assert.ok(isTypoEmail(e), e);
  for (const e of ['a@gmail.com', 'a@ymail.com', 'a@mail.com', 'a@email.com', 'a@yahoo.co.in', 'a@yahoo.in', 'a@hotmail.co.uk', 'a@live.com', 'a@gmx.com', 'a@creator.in', '', null]) assert.ok(!isTypoEmail(e), String(e));
  const c = extractContacts([{ where: 'about', text: 'Business: creator@gmail.co' }]);
  assert.deepEqual([c.emails, c.typo_emails.map(x => x.value), c.primary.channel], [[], ['creator@gmail.co'], 'none']);

  await add('a', { to_email: 'creator@gmail.co' });
  await add('n');
  await db.exec("DELETE FROM emails WHERE channel_id = 'n'");
  // Stored before this check: the address is still in the ordinary list.
  for (const id of ['a', 'n']) await db.exec('INSERT OR REPLACE INTO channel_contacts (channel_id, data, primary_channel, checked_at) VALUES (?, ?, ?, ?)', [id, JSON.stringify({ emails: [{ value: 'creator@gmail.co', where: 'about' }] }), 'email', '2026-12-01T00:00:00Z']);
  const items = (await t.call('GET', '/outreach/overview')).body.items;
  const get = (id) => items.find(i => i.channel_id === id);
  assert.deepEqual([get('n').email, get('n').typo_email], [null, 'creator@gmail.co']);
  assert.deepEqual(get('a').draft_issues, ['typo_email']);
  assert.deepEqual((await out.scheduleOutreach(t.deps, ['e-a'])).skipped.map(x => x.reason), ['typo_email']);
  await t.call('POST', '/outreach/channels/a/manual-email', { email: 'creator@gmail.com' });
  const r = await out.scheduleOutreach(t.deps, ['e-a']);
  assert.equal(r.length, 1);
  assert.equal((await db.queryOne("SELECT to_email FROM emails WHERE id = 'e-a'")).to_email, 'creator@gmail.com');
});

const MIN = 60000;
/** The queue's timer, every minute from `from` to `to`. Returns what was sent: [{ to, at }]. */
async function runQueue(from, to) {
  const log = [];
  for (let at = Date.parse(from); at <= Date.parse(to); at += MIN) {
    await processDue({ ...t.deps, log: { info() {}, warn() {} } }, { now: new Date(at) });
    while (log.length < mails.length) log.push({ to: mails[log.length].to, at });
  }
  return log;
}
const perDay = (log) => log.reduce((a, x) => { const d = new Date(x.at).toISOString().slice(0, 10); a[d] = (a[d] || 0) + 1; return a; }, {});
const gaps = (log) => log.slice(1).map((x, i) => (x.at - log[i].at) / MIN);

test('back after two days off: the backlog goes out 3 minutes apart and within the daily cap, nothing twice', async () => {
  await out.saveOutreachSettings(db, { daily_cap: 15 });
  // As planned before the server stopped: 15 on the 12th, 4 on the 13th, 2 on the 14th.
  const plan = [['2026-12-12', 15], ['2026-12-13', 4], ['2026-12-14', 2]];
  for (const [day, n] of plan) {
    for (let i = 0; i < n; i++) await add(`${day.slice(-2)}-${i}`, { status: 'scheduled', scheduled_at: `${day}T04:${String(i * 3).padStart(2, '0')}:00.000Z` });
  }
  // On again on the 14th, before that day's own two are due.
  const log = await runQueue('2026-12-14T03:38:00Z', '2026-12-15T06:00:00Z');
  assert.equal(log.length, 21);
  assert.equal(new Set(log.map(x => x.to)).size, 21, 'each address once');
  assert.deepEqual(perDay(log), { '2026-12-14': 15, '2026-12-15': 6 });
  assert.ok(Math.min(...gaps(log)) >= 3, `gaps: ${gaps(log)}`);
  assert.equal(new Date(log[0].at).toISOString(), '2026-12-14T03:38:00.000Z', 'starts right away');
  assert.equal(new Date(log[15].at).toISOString().slice(0, 13), '2026-12-15T04', 'the rest waits for the next morning');
  assert.equal((await db.queryOne("SELECT COUNT(*) AS n FROM emails WHERE status != 'sent'")).n, 0);
});

test('cap and gap are checked again at sending, whatever the plan says; a paused market is left alone', async () => {
  await out.saveOutreachSettings(db, { daily_cap: 3, sender_by_market: { IN: 'env' } });
  // Two went out today already; three are all planned for the same minute.
  await add('s1', { status: 'sent', sent_at: '2026-12-14T04:00:00.000Z', last_attempt_at: '2026-12-14T04:00:00.000Z' });
  await add('s2', { status: 'sent', sent_at: '2026-12-14T05:00:00.000Z', last_attempt_at: '2026-12-14T05:00:00.000Z' });
  for (const id of ['a', 'b', 'c']) await add(id, { status: 'scheduled', scheduled_at: '2026-12-14T05:01:00.000Z' });
  await add('bd', { status: 'scheduled', scheduled_at: '2026-12-12T05:01:00.000Z', country: 'BD' });
  const log = await runQueue('2026-12-14T05:01:00Z', '2026-12-15T05:00:00Z');
  assert.equal(new Date(log[0].at).toISOString(), '2026-12-14T05:03:00.000Z', '3 minutes after the last one');
  assert.deepEqual(perDay(log), { '2026-12-14': 1, '2026-12-15': 2 });
  assert.ok(Math.min(...gaps(log)) >= 3);
  const bd = await db.queryOne("SELECT status, scheduled_at FROM emails WHERE id = 'e-bd'");
  assert.deepEqual({ ...bd }, { status: 'scheduled', scheduled_at: '2026-12-12T05:01:00.000Z' });
});

test('daily summary: per UTC day, newest first, with what is still to go today', async () => {
  const now = new Date('2026-12-11T06:00:00Z');
  await add('a', { status: 'sent', sent_at: '2026-12-10T05:00:00Z' });
  await add('b', { status: 'sent', sent_at: '2026-12-11T05:00:00Z' });
  await add('c', { status: 'scheduled', scheduled_at: '2026-12-11T07:00:00Z' });
  await add('d', { status: 'scheduled', scheduled_at: '2026-12-12T04:00:00Z' });
  const days = await out.dailySummaries(db, { now });
  assert.deepEqual(days.map(d => [d.day, d.left, d.items.length]), [['2026-12-11', 1, 1], ['2026-12-10', 0, 1]]);
  const { channel_name, subject, opening } = days[0].items[0];
  assert.deepEqual({ channel_name, subject, opening }, { channel_name: 'Creator b', subject: 'Idea for b', opening: 'First one. Second one.' });
  assert.equal((await t.call('GET', '/outreach/daily-summary')).status, 200);
});

test('a second copy of the server ends at once, before any background job', async () => {
  const busy = http.createServer(() => {});
  await new Promise(r => busy.listen(0, r));
  const code = `const { start } = require('./server/index'); const c = { ...require('./server/demo').demoConfig({ PORT: '${busy.address().port}' }), background: true };
    start(c, { db: require('./server/db').openDb(':memory:'), startBackground: () => console.log('JOBS STARTED') });`;
  const child = spawn(process.execPath, ['-e', code], { cwd: path.join(__dirname, '../..') });
  let text = '';
  child.stdout.on('data', d => { text += d; }); child.stderr.on('data', d => { text += d; });
  const exit = await new Promise(r => child.on('exit', r));
  busy.close();
  assert.equal(exit, 1, text);
  assert.match(text, /EADDRINUSE/);
  assert.doesNotMatch(text, /JOBS STARTED/);
});
