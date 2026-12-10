const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extractContacts, normalizePhone, waLink } = require('../contact-extract');

test('normalizePhone handles PK and IN mobile formats and rejects the rest', () => {
  assert.equal(normalizePhone('0300 1234567'), '+923001234567');
  assert.equal(normalizePhone('+92 300 1234567'), '+923001234567');
  assert.equal(normalizePhone('0092-300-1234567'), '+923001234567');
  assert.equal(normalizePhone('98765 43210'), '+919876543210');
  assert.equal(normalizePhone('+91 98765 43210'), '+919876543210');
  assert.equal(normalizePhone('12345'), null);
  assert.equal(normalizePhone('5876543210'), null); // IN mobiles start 6-9
});

test('a wa.me link is a confirmed WhatsApp and becomes the primary contact', () => {
  const c = extractContacts([
    { where: 'video', text: 'Business: creator@gmail.com\nChat with me https://wa.me/923001234567' },
  ]);
  assert.deepEqual(c.whatsapp, [{ value: '+923001234567', where: 'video', how: 'link' }]);
  assert.deepEqual(c.primary, { channel: 'whatsapp', value: '+923001234567', confirmed: true });
  assert.equal(c.emails[0].value, 'creator@gmail.com');
});

test('a number on a WhatsApp line is labeled; a bare number is only a phone', () => {
  const c = extractContacts([
    { where: 'about', text: 'For promotion WhatsApp: +91 98765 43210' },
    { where: 'video', text: 'Call 0300-7654321 for details' },
  ]);
  assert.deepEqual(c.whatsapp.map(w => [w.value, w.how]), [['+919876543210', 'labeled'], ['+923007654321', 'phone']]);
  assert.equal(c.primary.channel, 'whatsapp');
});

test('email beats an unconfirmed phone; an unconfirmed phone beats nothing', () => {
  const both = extractContacts([{ where: 'about', text: 'Contact 0300 1234567 · mail: Promo.Deals@Gmail.com.' }]);
  assert.deepEqual(both.primary, { channel: 'email', value: 'promo.deals@gmail.com', confirmed: true });
  const phoneOnly = extractContacts([{ where: 'about', text: 'Contact 0300 1234567' }]);
  assert.deepEqual(phoneOnly.primary, { channel: 'phone', value: '+923001234567', confirmed: false });
});

test('WhatsApp group / channel invites are kept apart and never used for 1:1', () => {
  const c = extractContacts([
    { where: 'video', text: 'Join our WhatsApp channel https://whatsapp.com/channel/0029VaABCdef and group chat.whatsapp.com/AbCdEf123' },
  ]);
  assert.equal(c.whatsapp.length, 0);
  assert.deepEqual(c.whatsapp_groups.map(g => g.value), ['whatsapp.com/channel/0029VaABCdef', 'chat.whatsapp.com/AbCdEf123']);
  assert.equal(c.primary.channel, 'none');
});

test('digits inside URLs (referral codes, ids) are not read as phone numbers', () => {
  const c = extractContacts([
    { where: 'video', text: 'Download: https://earnapp.example/ref?code=9876543210 and https://youtu.be/abc/03001234567' },
  ]);
  assert.equal(c.whatsapp.length, 0);
});

test('about text wins over video text, duplicates collapse, junk emails are dropped', () => {
  const c = extractContacts([
    { where: 'video', text: 'mail me creator@gmail.com · support@paytm.com · noreply@youtube.com' },
    { where: 'about', text: 'Business: creator@gmail.com' },
  ]);
  // support@ / noreply@ are company inboxes, never the creator.
  assert.deepEqual(c.emails, [{ value: 'creator@gmail.com', where: 'about' }]);
});

test('Instagram / Telegram handles are a DM fallback; Telegram invite links are not', () => {
  const ig = extractContacts([{ where: 'video', text: 'Follow instagram.com/earn_with_ali and t.me/earnwithali' }]);
  assert.deepEqual(ig.primary, { channel: 'dm', value: 'instagram.com/earn_with_ali', confirmed: true });
  const tgInvite = extractContacts([{ where: 'video', text: 'Join t.me/+AbCdEfGh123' }]);
  assert.equal(tgInvite.primary.channel, 'none');
  assert.equal(extractContacts([{ where: 'video', text: 'see instagram.com/p/Cxyz123' }]).instagram.length, 0);
});

test('waLink builds a wa.me URL with an encoded prefilled message', () => {
  assert.equal(waLink('+923001234567'), 'https://wa.me/923001234567');
  assert.equal(waLink('+919876543210', 'Hi Ali, quick collab?'), 'https://wa.me/919876543210?text=Hi%20Ali%2C%20quick%20collab%3F');
  assert.equal(waLink(null), null);
});

test('a dash in front of an email is punctuation, not part of the address', () => {
  const ex = require('../contact-extract').extractContacts;
  const of = (text) => ex([{ where: 'about', text }]).emails.map(e => e.value);
  assert.deepEqual(of('for promotion contact:-creator.one@creators.test'), ['creator.one@creators.test']);
  assert.deepEqual(of('mail _a-b@creators.test or c+d@creators.test'), ['_a-b@creators.test', 'c+d@creators.test']);
});

test('shared mailboxes are kept apart from the creator\'s own address', () => {
  const { extractContacts, isGenericEmail } = require('../contact-extract');
  for (const a of ['customercare', 'customer.support', 'support', 'info', 'Help', 'helpdesk', 'noreply', 'no-reply', 'do-not-reply']) assert.equal(isGenericEmail(`${a}@brand.test`), true, a);
  for (const a of ['info.creator', 'infotech', 'helpful', 'supportrahul', 'contact', 'norep']) assert.equal(isGenericEmail(`${a}@brand.test`), false, a);
  const only = extractContacts([{ where: 'about', text: 'Contact: customercare@brand.test' }]);
  assert.deepEqual([only.emails, only.generic_emails.map(e => e.value), only.primary.channel], [[], ['customercare@brand.test'], 'none']);
  const both = extractContacts([{ where: 'about', text: 'info@brand.test' }, { where: 'video', text: 'me: creator@mail.test' }]);
  assert.deepEqual([both.emails.map(e => e.value), both.primary.value], [['creator@mail.test'], 'creator@mail.test']);
});
