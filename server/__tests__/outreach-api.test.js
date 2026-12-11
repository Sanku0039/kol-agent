const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, fakeYouTube, fakeLlm, promptKind, testConfig } = require('./helpers');
const { openDb } = require('../db');
const { createQuota } = require('../youtube-quota');
const { createSecrets } = require('../secrets');
const { createMailer } = require('../mailer');
const { processDue } = require('../send-queue');

const CHANNELS = [
  { id: 'UCpk1', title: 'PK Earning One', description: 'online earning app. Business: pk.one@creators.test', country: 'PK', uploads: [{ title: 'Earning app proof', description: 'WhatsApp https://wa.me/923001234567' }] },
  { id: 'UCpk2', title: 'PK Earning Two', description: 'earning tips', country: 'PK', uploads: [{ title: 'Jazzcash earning', description: 'collab: pk.two@creators.test' }] },
  { id: 'UCin1', title: 'IN Earning One', description: 'paise kamane wala app. mail in.one@creators.test', country: 'IN', uploads: [{ title: 'UPI app' }] },
  { id: 'UCnone', title: 'PK No Contact', description: 'earning app', country: 'PK', uploads: [{ title: 'video' }] },
];

const BODY = 'Hi {name}, your recent video on earning apps explained the withdrawal steps really clearly, and your comments show viewers actually trying it themselves. EARN111 is an offerwall app where users complete small tasks and earn real money on their phones every day. We would love one dedicated video about EARN111 with our download link in the description. If you are interested, message us on WhatsApp or Telegram, or simply reply to this email and we will share the details and a test account with you.';

let t;
const sent = [];
before(async () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db });
  const config = testConfig({ smtp: { host: 'smtp.gmail.com', port: 465, user: 'pk-sender@example.com', pass: 'abcdabcdabcdabcd' } });
  const secrets = createSecrets(config.mailboxKey);
  const mailer = createMailer({
    config, db, secrets, log: { info() {}, warn() {} },
    createTransport: (opts) => ({
      verify: async () => { if (opts.auth.pass === 'wrongwrong') throw new Error('Invalid login'); },
      sendMail: async (m) => { sent.push({ from: opts.auth.user, ...m }); return { messageId: `<${sent.length}@test>` }; },
    }),
  });
  const llm = fakeLlm((args) => {
    if (promptKind(args) === 'review') {
      const pk1 = args.messages[0].content.includes('PK Earning One');
      return JSON.stringify({ score: pk1 ? 85 : 55, reasons: ['r'], risks: [], audience_language: 'urdu', pitch_angle: 'p' });
    }
    if (promptKind(args) === 'draft') {
      const name = /channel_name: (.*)/.exec(args.messages[0].content)[1];
      if (name === 'PK Earning Two') return JSON.stringify({ subject: `Collab with ${name}`, body: BODY.replace('{name}', name) + ' Our fee is Rs 5000.', whatsapp: 'hi' });
      return JSON.stringify({ subject: `Collab with ${name}`, body: BODY.replace('{name}', name), whatsapp: 'hi' });
    }
    return '{}';
  });
  t = await startTestApp({ config, overrides: { db, quota, youtube: fakeYouTube(CHANNELS, { quota }), llm, mailer, secrets } });

  const s = await t.call('POST', '/discovery/searches', { keywords: 'earning', markets: ['PK', 'IN'] });
  await t.deps.tasks.idle();
  await t.call('POST', `/discovery/searches/${s.body.id}/review`, {});
  await t.deps.tasks.idle();
});
after(async () => { await t.close(); });

const overview = async () => (await t.call('GET', '/outreach/overview')).body;
const item = (ov, name) => ov.items.find(i => i.channel_name === name);

test('the review fetched contacts too: public email and confirmed WhatsApp', async () => {
  const ov = await overview();
  assert.equal(item(ov, 'PK Earning One').email, 'pk.one@creators.test');
  assert.equal(item(ov, 'PK Earning One').whatsapp, '+923001234567');
  assert.equal(item(ov, 'PK Earning Two').email, 'pk.two@creators.test', 'found in a video description');
  assert.equal(item(ov, 'PK No Contact').email, null);
  assert.equal(ov.stats.need_manual, 1);
  assert.equal(ov.stats.to_draft, 3);
});

test('drafts: clean drafts are ready, a draft naming a price is flagged', async () => {
  const r = await t.call('POST', '/outreach/drafts', {});
  assert.equal(r.body.queued, 3);
  await t.deps.tasks.idle();
  const ov = await overview();
  assert.equal(ov.stats.drafts, 3);
  const two = item(ov, 'PK Earning Two');
  assert.ok(two.draft_issues.includes('mentions_price'));
  const one = item(ov, 'PK Earning One');
  assert.deepEqual(one.draft_issues, []);
  assert.match(one.contact.body, /Best regards/);
  assert.match(one.contact.body, /reply "no"/);
  assert.equal(one.contact.to_email, 'pk.one@creators.test');
});

test('send needs a Gmail for the country; PK gets one, IN has none and stays a draft', async () => {
  const ov = await overview();
  const ids = ov.items.filter(i => i.contact).map(i => i.contact.id);
  assert.equal((await t.call('POST', '/outreach/send', { email_ids: ids })).body.code, 'NO_SENDER');

  const set = await t.call('PUT', '/outreach/settings', { sender_by_market: { PK: 'env' } });
  assert.equal(set.status, 200);
  assert.equal((await t.call('PUT', '/outreach/settings', { sender_by_market: { IN: 'env' } })).body.code, 'SENDER_TAKEN');

  const r = await t.call('POST', '/outreach/send', { email_ids: ids, enable_auto: true });
  assert.equal(r.body.scheduled, 1, 'only the clean PK draft; the flagged one and IN wait');
  assert.deepEqual(r.body.settings.auto_send_by_market, { PK: true, IN: false, BD: false }, 'only the market just sent');
  assert.equal(r.body.settings.first_batch_sent, true);
  const after1 = await overview();
  assert.equal(item(after1, 'PK Earning One').contact.status, 'scheduled');
  assert.equal(item(after1, 'PK Earning One').contact.sender_key, 'env');
  assert.equal(item(after1, 'PK Earning Two').contact.status, 'draft');
  assert.equal(item(after1, 'IN Earning One').contact.status, 'draft');
});

test('the queue sends from the scheduled Gmail with reply-to set', async () => {
  const r = await processDue(t.deps, { now: new Date(Date.now() + 60 * 1000) });
  assert.equal(r.sent, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].from, 'pk-sender@example.com');
  assert.equal(sent[0].to, 'pk.one@creators.test');
  assert.equal(sent[0].replyTo, 'pk-sender@example.com');
  const ov = await overview();
  const one = item(ov, 'PK Earning One');
  assert.equal(one.contact.status, 'sent');
  assert.equal(one.contact.body, null, 'sent bodies are left out of the overview');
  const e = await t.call('GET', `/outreach/emails/${one.contact.id}`);
  assert.match(e.body.body, /^Hi PK Earning One/);
  assert.equal(ov.today.env.sent, 1);
});

test('editing a flagged draft clears its flags so it can be sent', async () => {
  const ov = await overview();
  const two = item(ov, 'PK Earning Two');
  const edit = await t.call('PATCH', `/outreach/emails/${two.contact.id}`, { subject: 'Hello', body: BODY.replace('{name}', 'PK Earning Two') });
  assert.equal(edit.status, 200);
  const r = await t.call('POST', '/outreach/send', { email_ids: [two.contact.id] });
  assert.equal(r.body.scheduled, 1);
});

test('pausing a market puts its queue back to draft; the worker never sends a paused market', async () => {
  const r = await t.call('PUT', '/outreach/settings', { send_markets: ['IN', 'BD'] });
  assert.deepEqual(r.body.send_markets, ['IN', 'BD']);
  const ov = await overview();
  assert.equal(item(ov, 'PK Earning Two').contact.status, 'draft');
  const q = await processDue(t.deps, { now: new Date(Date.now() + 3600 * 1000) });
  assert.equal(q.sent, 0);
  await t.call('PUT', '/outreach/settings', { send_markets: ['PK', 'IN', 'BD'] });
});

test('stages: cooperated implies contacted; un-ticking contacted clears both', async () => {
  const ov = await overview();
  const id = item(ov, 'PK Earning One').contact.id;
  const a = await t.call('PUT', `/outreach/emails/${id}/stage`, { cooperated: true });
  assert.ok(a.body.contacted_at && a.body.cooperated_at);
  const b = await t.call('PUT', `/outreach/emails/${id}/stage`, { contacted: false });
  assert.equal(b.body.contacted_at, null);
  assert.equal(b.body.cooperated_at, null);
  assert.equal((await t.call('PUT', `/outreach/emails/${id}/stage`, {})).status, 400);
});

test('manual email: stored, and with auto-send on it is drafted at once', async () => {
  const ov = await overview();
  const none = item(ov, 'PK No Contact');
  assert.equal((await t.call('POST', `/outreach/channels/${none.channel_id}/manual-email`, { email: 'nope' })).status, 400);
  const r = await t.call('POST', `/outreach/channels/${none.channel_id}/manual-email`, { email: 'Found@Creators.test' });
  assert.equal(r.body.email, 'found@creators.test');
  assert.equal(r.body.drafting, true);
  await t.deps.tasks.idle();
  const after1 = item(await overview(), 'PK No Contact');
  assert.equal(after1.email_source, 'manual');
  assert.equal(after1.contact.status, 'scheduled', 'auto-send scheduled it');
});

test('a Gmail is verified before it is saved, encrypted, and can be removed', async () => {
  const bad = await t.call('POST', '/outreach/mailboxes', { email: 'in-sender@gmail.com', app_password: 'wrongwrong' });
  assert.equal(bad.body.code, 'LOGIN_FAILED');
  const ok = await t.call('POST', '/outreach/mailboxes', { email: 'in-sender@gmail.com', app_password: 'abcd abcd abcd abcd' });
  assert.equal(ok.status, 200);
  const row = await t.deps.db.queryOne('SELECT credentials FROM mailboxes WHERE id = ?', [ok.body.id]);
  assert.ok(!row.credentials.includes('abcd'));
  await t.call('PUT', '/outreach/settings', { sender_by_market: { IN: ok.body.id } });
  const ov = await overview();
  const ids = ov.items.filter(i => i.contact?.status === 'draft').map(i => i.contact.id);
  const s = await t.call('POST', '/outreach/send', { email_ids: ids });
  assert.equal(s.body.scheduled, 2, 'IN now has a Gmail; the PK draft goes again too');
  assert.equal(item(await overview(), 'IN Earning One').contact.sender_key, ok.body.id);

  const del = await t.call('DELETE', `/outreach/mailboxes/${ok.body.id}`);
  assert.equal(del.status, 200);
  const ov2 = await overview();
  assert.equal(item(ov2, 'IN Earning One').contact.status, 'draft');
  assert.equal(ov2.settings.sender_by_market.IN, null);
});

test('a missing Gmail fails the send at once instead of using another account', async () => {
  const one = item(await overview(), 'IN Earning One');
  await t.deps.db.exec("UPDATE emails SET status = 'scheduled', scheduled_at = '2000-01-01T00:00:00Z', sender_key = 'gone' WHERE id = ?", [one.contact.id]);
  const before = sent.length;
  const r = await processDue(t.deps, { now: new Date(Date.now() + 3600 * 1000) });
  assert.equal(r.failed, 1);
  assert.ok(!sent.slice(before).some(m => m.to === 'in.one@creators.test'), 'never sent from another account');
  assert.ok(sent.slice(before).every(m => m.from === 'pk-sender@example.com'), 'due PK emails still go from the PK Gmail');
  const after1 = item(await overview(), 'IN Earning One');
  assert.equal(after1.contact.status, 'failed');
  assert.match(after1.contact.send_error, /removed/);
});

test('one email per address: a draft to an address already sent to is labelled and never scheduled; two drafts to one address go once', async () => {
  const db = t.deps.db;
  await t.call('PUT', '/outreach/settings', { sender_by_market: { PK: 'env' }, send_markets: ['PK', 'IN', 'BD'] });
  const at = new Date().toISOString();
  // Two more PK channels, each with a clean draft; one address was already sent to from an older channel.
  for (const [id, to] of [['dupA', 'twice@creators.test'], ['dupB', 'twice@creators.test'], ['dupOld', 'done@creators.test'], ['dupC', 'done@creators.test']]) {
    await db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES (?, ?, ?, 'PK', ?)", [id, `https://youtube.com/channel/${id}`, `Dup ${id}`, at]);
    const status = id === 'dupOld' ? 'sent' : 'draft';
    await db.exec('INSERT INTO emails (id, channel_id, to_email, subject, body, status, sent_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [`e-${id}`, id, to, 'Hello', BODY.replace('{name}', id), status, status === 'sent' ? '2026-10-01 10:00:00' : null, at]);
    if (status === 'draft') await db.exec("INSERT INTO drafts (channel_id, status, issues, updated_at) VALUES (?, 'done', '[]', ?)", [id, at]);
  }
  const ov = await overview();
  const c = item(ov, 'Dup dupC');
  assert.ok(c.draft_issues.includes('already_emailed'), 'the page says why it will not be sent');
  assert.equal(c.already_emailed_at, '2026-10-01 10:00:00');
  assert.ok(!item(ov, 'Dup dupA').draft_issues.includes('already_emailed'));

  const r = await t.call('POST', '/outreach/send', { email_ids: ['e-dupA', 'e-dupB', 'e-dupC'] });
  assert.equal(r.body.scheduled, 1, 'twice@ goes once');
  assert.deepEqual(r.body.skipped.map(s => s.reason).sort(), ['already_emailed', 'already_queued']);
  const st = Object.fromEntries((await db.query("SELECT id, status FROM emails WHERE id LIKE 'e-dup%'")).rows.map(x => [x.id, x.status]));
  assert.equal(st['e-dupC'], 'draft');
  assert.equal([st['e-dupA'], st['e-dupB']].filter(s => s === 'scheduled').length, 1);
  // Asked again later: the one still a draft is now a duplicate of the queued one.
  const again = await t.call('POST', '/outreach/send', { email_ids: ['e-dupA', 'e-dupB'] });
  assert.equal(again.body.scheduled, 0);
});
