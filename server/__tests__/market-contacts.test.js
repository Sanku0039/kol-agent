// Contact per market: its own contact is used as a whole, drafts already
// written get it without the model, and a draft with another contact, or
// not reviewed, is never scheduled.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, fakeYouTube, fakeLlm, testConfig } = require('./helpers');
const { openDb } = require('../db');
const { createQuota } = require('../youtube-quota');
const { createSecrets } = require('../secrets');
const { createMailer } = require('../mailer');
const { processDue } = require('../send-queue');
const o = require('../outreach-email');
const out = require('../outreach');

const BRIEF = { sender_name: 'Alex', sender_title: 'App staff', contact_whatsapp: '920000000001', contact_telegram: 'https://t.me/alex1' };
const CONTACTS = { IN: { sender_title: 'App staff', contact_whatsapp: '+91 00000 00002', from_name: 'App India' } };
const TEXT = 'Hi Creator,\n\nI liked your video. If interested, reply to this email or message us on WhatsApp or Telegram using the details under my signature.';
const draft = (b, text = TEXT) => `${text}\n\n${o.signature(b)}\n\n${o.OPT_OUT}`;

test('a market without its own contact keeps the default; its own is used whole, blanks included', () => {
  assert.equal(o.signature(o.briefForMarket(BRIEF, CONTACTS, 'PK')), o.signature(BRIEF));
  assert.equal(o.signature(o.briefForMarket(BRIEF, CONTACTS, 'IN')), 'Best regards,\nApp staff\nWhatsApp: +91 00000 00002 (wa.me/910000000002)');
  const sys = o.buildMessages({ country: 'IN', channel_name: 'x' }, o.briefForMarket(BRIEF, CONTACTS, 'IN')).system;
  assert.match(sys, /message us on WhatsApp \(/);
  assert.doesNotMatch(sys, /Telegram/);
  assert.match(o.buildMessages({ country: 'PK', channel_name: 'x' }, BRIEF).system, /WhatsApp or Telegram/);
});

test('replaceContact changes the signature and the chats named, nothing else', () => {
  const b = o.briefForMarket(BRIEF, CONTACTS, 'IN');
  const r = o.replaceContact(draft(BRIEF), b);
  assert.equal(r, draft(b, TEXT.replace('WhatsApp or Telegram', 'WhatsApp')));
  assert.equal(o.replaceContact(r, b), r, 'a second time changes nothing');
  const plain = 'Hi Creator,\n\nYour WhatsApp status tutorial was clear. Could you reply with your rate?';
  assert.equal(o.replaceContact(draft({}, plain), b), draft(b, plain), 'a draft that had no contact gets one');
  assert.throws(() => o.replaceContact('Hi, no signature here', b));
  assert.throws(() => o.replaceContact(draft(BRIEF, 'Ping me on Telegram.'), b), /Telegram/);
});

test('wrongContact: another number, name or Telegram, or a missing number', () => {
  const b = o.briefForMarket(BRIEF, CONTACTS, 'IN');
  const wrong = (body, m = 'IN') => o.wrongContact(body, BRIEF, CONTACTS, m);
  assert.equal(wrong(draft(b)), false);
  assert.equal(wrong(draft(BRIEF)), true);
  assert.equal(wrong(draft({})), true, 'no contact at all');
  assert.equal(wrong(draft(b, 'Hi, this is Alex.')), true, 'the default name in the text');
  assert.equal(wrong(draft(b, 'Hi Alexander,')), false, 'only as a whole word');
  assert.equal(wrong(draft(b, 'See t.me/alex1')), true);
  assert.equal(wrong(draft(BRIEF), 'PK'), false, 'not checked for a market on the default contact');
});

let t;
const mails = [];
before(async () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db });
  const config = testConfig({ smtp: { host: 'smtp.gmail.com', port: 465, user: 'sender@example.com', pass: 'abcdabcdabcdabcd' } });
  const secrets = createSecrets(config.mailboxKey);
  const mailer = createMailer({ config, db, secrets, log: { info() {}, warn() {} }, createTransport: () => ({ sendMail: async (m) => { mails.push(m); return { messageId: '<1@test>' }; } }) });
  t = await startTestApp({ config, overrides: { db, quota, youtube: fakeYouTube([], { quota }), llm: fakeLlm(() => '{}'), mailer, secrets } });
  for (const [id, body] of [['a', draft(BRIEF)], ['b', draft(o.briefForMarket(BRIEF, CONTACTS, 'IN'))], ['c', draft(o.briefForMarket(BRIEF, CONTACTS, 'IN'))]]) {
    await db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES (?, ?, ?, 'IN', '2026-12-01T00:00:00Z')", [id, `u-${id}`, id]);
    await db.exec("INSERT INTO emails (id, channel_id, to_email, subject, body, status, created_at) VALUES (?, ?, ?, 'S', ?, 'draft', '2026-12-01T00:00:00Z')", [`e-${id}`, id, `${id}@creators.test`, body]);
    await db.exec("INSERT INTO drafts (channel_id, status, issues, updated_at) VALUES (?, 'done', '[]', '2026-12-01T00:00:00Z')", [id]);
  }
});
after(async () => { await t.close(); });

test('only a reviewed draft with the right contact is scheduled, and From carries the market name', async () => {
  const s = await t.call('PUT', '/outreach/settings', { brief: BRIEF, contacts_by_market: CONTACTS, require_review_by_market: { IN: true }, sender_by_market: { IN: 'env' }, send_markets: ['IN'] });
  assert.equal(s.body.contacts_by_market.IN.contact_telegram, '');
  assert.equal(s.body.contacts_by_market.PK, null);
  assert.equal((await t.call('PUT', '/outreach/emails/e-a/review', { approved: true })).status, 200);
  assert.equal((await t.call('PUT', '/outreach/emails/e-b/review', { approved: true })).status, 200);
  const items = (await t.call('GET', '/outreach/overview')).body.items;
  const issues = (id) => items.find(i => i.channel_id === id).draft_issues;
  assert.deepEqual([issues('a'), issues('b'), issues('c')], [['wrong_contact'], [], ['not_reviewed']]);
  const r = await t.call('POST', '/outreach/send', { email_ids: ['e-a', 'e-b', 'e-c'] });
  assert.equal(r.body.scheduled, 1);
  assert.deepEqual(r.body.skipped.map(x => x.reason).sort(), ['not_reviewed', 'wrong_contact']);
  await processDue(t.deps, { now: new Date(Date.now() + 60000) });
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].from, { name: 'App India', address: 'sender@example.com' });
  assert.equal(mails[0].to, 'b@creators.test');
});

test('a reviewed draft is not rewritten; taking the review back holds it again', async () => {
  assert.equal((await t.call('POST', '/outreach/drafts', { channel_ids: ['a'], regenerate: true })).body.queued, 0);
  await t.call('PUT', '/outreach/emails/e-a/review', { approved: false });
  assert.deepEqual(out.draftBlocks(await out.getOutreachSettings(t.deps.db), { country: 'IN', body: draft(BRIEF), approved_at: null }), ['wrong_contact', 'not_reviewed']);
});

test('a shared mailbox is labelled, gets no draft and is never scheduled, unless the operator typed it', async () => {
  const { db } = t.deps;
  const body = draft(o.briefForMarket(BRIEF, CONTACTS, 'IN'));
  for (const id of ['g1', 'g2']) await db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES (?, ?, ?, 'IN', '2026-12-01T00:00:00Z')", [id, `u-${id}`, id]);
  await out.saveContacts(db, 'g1', { about: 'mail support@brand.test' });
  // A draft written before the rule existed.
  await db.exec("INSERT INTO emails (id, channel_id, to_email, subject, body, status, created_at) VALUES ('e-g2', 'g2', 'info@brand.test', 'S', ?, 'draft', '2026-12-01T00:00:00Z')", [body]);
  await db.exec("INSERT INTO drafts (channel_id, status, issues, approved_at, updated_at) VALUES ('g2', 'done', '[]', '2026-12-02T00:00:00Z', '2026-12-01T00:00:00Z')");
  const get = async (id) => (await t.call('GET', '/outreach/overview')).body.items.find(i => i.channel_id === id);
  const g1 = await get('g1');
  assert.deepEqual([g1.email, g1.generic_email], [null, 'support@brand.test']);
  assert.equal((await t.call('POST', '/outreach/drafts', { channel_ids: ['g1'] })).body.queued, 0);
  assert.deepEqual((await get('g2')).draft_issues, ['generic_email']);
  const r = await t.call('POST', '/outreach/send', { email_ids: ['e-g2'] });
  assert.deepEqual([r.body.scheduled, r.body.skipped[0].reason], [0, 'generic_email']);
  await t.call('POST', '/outreach/channels/g2/manual-email', { email: 'info@brand.test' });
  assert.deepEqual((await get('g2')).draft_issues, []);
});
