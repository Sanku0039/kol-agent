/**
 * Pull outreach contacts out of a YouTube channel's public text: the channel
 * "About" description and the descriptions of its recent uploads.
 *
 * Measured on the first real PK/IN job (33 channels): 28 publish some
 * contact, but mostly in *video* descriptions, not the About text
 * (WhatsApp mentioned in 13 video descriptions vs 4 About sections). Emails
 * are the most common (18 / 33); a personal phone / WhatsApp number shows up
 * on roughly a quarter. Many "WhatsApp" mentions are group / channel invite
 * links, which can't be used for a 1:1 pitch, so they're kept apart.
 *
 * Pure: text in, structured contacts out. No network, no secrets.
 */

const URL_RE = /\bhttps?:\/\/[^\s<>"')]+|\b(?:www\.)?[a-z0-9-]+\.(?:com|me|in|pk|link|ly|gg|io|co)\/[^\s<>"')]*/gi;

// wa.me/923001234567 · api.whatsapp.com/send?phone=91... · whatsapp://send?phone=
const WA_LINK_RE = /(?:wa\.me\/|whatsapp\.com\/send\/?\?(?:[^\s]*&)?phone=|whatsapp:\/\/send\?phone=)\+?(\d{10,15})/gi;
// Group / channel invites — public broadcast, not a person.
const WA_GROUP_RE = /\b(?:https?:\/\/)?(?:chat\.whatsapp\.com\/[A-Za-z0-9]+|(?:www\.)?whatsapp\.com\/channel\/[A-Za-z0-9]+)/gi;
const WA_WORD_RE = /whats\s?app|watsapp|whatsap|\bwa\b|\bw\/a\b|واٹس ایپ|व्हाट्सएप/i;

// PK mobiles: 03xx xxxxxxx / +92 3xx xxxxxxx. IN mobiles: [6-9]xxxxxxxxx / +91 ...
const PHONE_RE = /(?<![\d\w])(?:(?:\+|00)?(92|91)[\s.-]?)?(0?3\d{2}[\s.-]?\d{7}|[6-9]\d{4}[\s.-]?\d{5})(?![\d])/g;

// Starts with a letter, digit or underscore: in "contact:-name@gmail.com" the dash is punctuation.
const EMAIL_RE = /[A-Z0-9_][A-Z0-9._%+-]*@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const TG_RE = /\bt\.me\/(\+?[A-Za-z0-9_]{3,64})/gi;
const IG_RE = /\binstagram\.com\/([A-Za-z0-9_.]{2,30})/gi;

// Addresses that are never the creator.
const EMAIL_BLOCK = /@(?:example\.|youtube\.com$|google\.com$)/i;

// A company's shared mailbox (customer care, support, info…), not the
// creator's own: kept apart and never written to. Only the whole name in
// front of the @ counts: "info.creator@" is somebody's own address.
const GENERIC_EMAIL = /^(?:customer[._-]?(?:care|support|service|services)|support|info|help|help[._-]?desk|(?:do[._-]?not|no)[._-]?reply|privacy|abuse|legal)(?:\+[^@]*)?@/i;
const isGenericEmail = (email) => GENERIC_EMAIL.test(String(email || '').trim());

// The mail services creators use, and real services whose name is one letter away.
const MAIL_DOMAINS = ['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com'];
const REAL_LOOKALIKES = new Set(['mail.com', 'email.com', 'ymail.com', 'cloud.com']);

/** One letter added, left out, changed, or two neighbours swapped. */
function oneSlipApart(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const x = a.slice(i);
  const y = b.slice(i);
  return x.slice(1) === y || x === y.slice(1) || x.slice(1) === y.slice(1)
    || (x.length > 1 && x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}

/**
 * An address whose mail service is almost certainly misspelt (gmail.co,
 * gmial.com, gmai.com). Never corrected here and never written to: a person
 * decides what the creator meant.
 */
function isTypoEmail(email) {
  const domain = String(email || '').trim().toLowerCase().split('@')[1] || '';
  if (!domain || MAIL_DOMAINS.includes(domain) || REAL_LOOKALIKES.has(domain)) return false;
  // Gmail has no other ending: gmail.in, gmail.con, gmail.com.pk…
  return domain.startsWith('gmail.') || MAIL_DOMAINS.some(d => oneSlipApart(domain, d));
}

/** Normalise a South Asian mobile to +E.164, or null if it isn't one. */
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (/^923\d{9}$/.test(d)) return '+' + d;            // +92 3xx xxxxxxx
  if (/^03\d{9}$/.test(d)) return '+92' + d.slice(1);  // 03xx xxxxxxx
  if (/^3\d{9}$/.test(d)) return '+92' + d;            // 3xx xxxxxxx after a stripped +92
  if (/^91[6-9]\d{9}$/.test(d)) return '+' + d;        // +91 xxxxx xxxxx
  if (/^[6-9]\d{9}$/.test(d)) return '+91' + d;        // xxxxx xxxxx
  return null;
}

function pushUnique(list, value, where, extra = {}) {
  if (!value || list.some(x => x.value === value)) return;
  list.push({ value, where, ...extra });
}

/**
 * @param {Array<{where:'about'|'video', text:string}>} sources
 * @returns {{
 *   emails: Array<{value,where}>,          // the creator's own
 *   generic_emails: Array<{value,where}>,  // shared mailboxes, never written to
 *   typo_emails: Array<{value,where}>,     // misspelt mail service, for a person to check
 *   whatsapp: Array<{value,where,how:'link'|'labeled'|'phone'}>,
 *   whatsapp_groups: Array<{value,where}>,
 *   telegram: Array<{value,where}>,
 *   instagram: Array<{value,where}>,
 *   primary: {channel:'whatsapp'|'email'|'phone'|'dm'|'none', value:string|null, confirmed:boolean}
 * }}
 */
function extractContacts(sources) {
  // About text first: a contact the creator put on the channel page is more
  // likely theirs than one inside a single video's description.
  const ordered = [...(sources || [])]
    .filter(s => s && s.text)
    .sort((a, b) => (a.where === 'about' ? 0 : 1) - (b.where === 'about' ? 0 : 1));

  const out = { emails: [], generic_emails: [], typo_emails: [], whatsapp: [], whatsapp_groups: [], telegram: [], instagram: [] };

  for (const { where, text } of ordered) {
    const s = String(text);

    for (const m of s.matchAll(WA_LINK_RE)) pushUnique(out.whatsapp, normalizePhone(m[1]), where, { how: 'link' });
    for (const m of s.matchAll(WA_GROUP_RE)) pushUnique(out.whatsapp_groups, m[0].replace(/^https?:\/\//i, ''), where);
    for (const m of s.matchAll(TG_RE)) pushUnique(out.telegram, `t.me/${m[1]}`, where);
    for (const m of s.matchAll(IG_RE)) {
      if (!/^(p|reel|reels|stories|explore|accounts)$/i.test(m[1])) pushUnique(out.instagram, m[1].replace(/\.$/, ''), where);
    }
    for (const m of s.matchAll(EMAIL_RE)) {
      const e = m[0].toLowerCase().replace(/\.$/, '');
      if (!EMAIL_BLOCK.test(e)) pushUnique(isTypoEmail(e) ? out.typo_emails : isGenericEmail(e) ? out.generic_emails : out.emails, e, where);
    }

    // Phone numbers: drop URLs first so referral codes and IDs inside links
    // don't read as numbers. A number on the same line as a WhatsApp keyword
    // is "labeled"; any other mobile is only a "phone" (unconfirmed).
    for (const line of s.replace(URL_RE, ' ').split(/\n/)) {
      const labeled = WA_WORD_RE.test(line);
      for (const m of line.matchAll(PHONE_RE)) {
        const n = normalizePhone((m[1] || '') + m[2]);
        if (!n) continue;
        const existing = out.whatsapp.find(x => x.value === n);
        if (existing) {
          if (labeled && existing.how === 'phone') existing.how = 'labeled';
          continue;
        }
        out.whatsapp.push({ value: n, where, how: labeled ? 'labeled' : 'phone' });
      }
    }
  }

  // Confirmed WhatsApp numbers ahead of bare phones, keeping source order.
  const rank = { link: 0, labeled: 1, phone: 2 };
  out.whatsapp.sort((a, b) => rank[a.how] - rank[b.how]);

  const wa = out.whatsapp[0];
  let primary;
  if (wa && wa.how !== 'phone') primary = { channel: 'whatsapp', value: wa.value, confirmed: true };
  else if (out.emails[0]) primary = { channel: 'email', value: out.emails[0].value, confirmed: true };
  else if (wa) primary = { channel: 'phone', value: wa.value, confirmed: false };
  else if (out.instagram[0]) primary = { channel: 'dm', value: `instagram.com/${out.instagram[0].value}`, confirmed: true };
  else if (out.telegram[0] && !out.telegram[0].value.includes('+')) primary = { channel: 'dm', value: out.telegram[0].value, confirmed: true };
  else primary = { channel: 'none', value: null, confirmed: false };

  return { ...out, primary };
}

/** wa.me link for a +E.164 number, optionally with a prefilled message. */
function waLink(e164, text) {
  const digits = String(e164 || '').replace(/\D/g, '');
  if (!digits) return null;
  return `https://wa.me/${digits}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}

module.exports = { isGenericEmail, isTypoEmail, extractContacts, normalizePhone, waLink };
