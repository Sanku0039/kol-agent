/**
 * KOL paste-import — turns a table copied out of Excel / Google Sheets into
 * normalized KOL + cooperation records.
 *
 * Pure functions only (no DB, no network) so the whole parsing / mapping /
 * normalizing path is unit-testable. The route layer in index.js does the
 * writes.
 *
 * Flow:
 *   parseTable(text)          → { headers, rows }        (TSV from a sheet copy, or CSV)
 *   autoMapHeaders(headers)   → { [colIndex]: fieldKey } (zh + en header synonyms)
 *   buildRecords(rows, map)   → [{ kol, deal, extra, errors, warnings }]
 *
 * Nothing in a row is silently dropped: any column that is not mapped to a
 * known field lands in `extra` (stored as JSON on kol_database.extra_fields).
 */

// ---------------------------------------------------------------------------
// Field catalogue. `group` decides where the value is written:
//   kol  → kol_database (master creator record)
//   deal → contacts (one cooperation record in the chosen campaign)
// `synonyms` are matched against normalized header text (lowercase, no
// spaces / punctuation). Order matters only for ties: earlier wins.
const FIELDS = [
  { key: 'profile_url',     group: 'kol',  label: '主页链接',     synonyms: ['url', 'link', 'channelurl', 'channellink', 'profileurl', 'profilelink', 'youtubelink', 'youtubeurl', 'ytlink', 'instagramlink', 'iglink', '链接', '主页', '主页链接', '频道链接', '频道地址', '账号链接', 'youtube链接', 'ins链接'] },
  { key: 'display_name',    group: 'kol',  label: '名称',         synonyms: ['name', 'channel', 'channelname', 'kol', 'kolname', 'creator', 'creatorname', 'influencer', '名称', '名字', '频道', '频道名', '频道名称', '达人', '达人名称', '博主', 'kol名称', '昵称'] },
  { key: 'username',        group: 'kol',  label: '账号 ID',      synonyms: ['username', 'handle', 'id', 'channelid', 'account', '账号', '用户名', 'id号'] },
  { key: 'platform',        group: 'kol',  label: '平台',         synonyms: ['platform', 'source', '平台', '渠道平台'] },
  { key: 'followers',       group: 'kol',  label: '粉丝 / 订阅', synonyms: ['followers', 'subscribers', 'subs', 'fans', 'subscriber', 'follower', '粉丝', '粉丝数', '订阅', '订阅数', '订阅者'] },
  { key: 'avg_views',       group: 'kol',  label: '平均播放',     synonyms: ['avgviews', 'averageviews', 'views', 'avgview', 'viewsavg', '播放', '平均播放', '均播', '平均播放量', '播放量'] },
  { key: 'engagement_rate', group: 'kol',  label: '互动率',       synonyms: ['engagement', 'engagementrate', 'er', '互动率', '互动'] },
  { key: 'country',         group: 'kol',  label: '国家',         synonyms: ['country', 'region', 'geo', 'market', '国家', '地区', '市场'] },
  { key: 'language',        group: 'kol',  label: '语言',         synonyms: ['language', 'lang', '语言', '语种'] },
  { key: 'category',        group: 'kol',  label: '类别',         synonyms: ['category', 'niche', 'genre', 'type', 'vertical', '类别', '类型', '品类', '领域', '垂类', '内容类型'] },
  { key: 'email',           group: 'kol',  label: '邮箱',         synonyms: ['email', 'mail', 'emailaddress', 'businessemail', '邮箱', '邮件', '电子邮箱', '联系邮箱'] },
  { key: 'whatsapp',        group: 'kol',  label: 'WhatsApp',     synonyms: ['whatsapp', 'wa', 'whatsappnumber', 'phone', 'mobile', 'contactnumber', 'number', '电话', '手机', '手机号', 'whatsapp号码', 'wa号码'] },
  { key: 'contact_channel', group: 'deal', label: '联系渠道',     synonyms: ['channelused', 'contactchannel', 'contactvia', 'via', '联系方式', '联系渠道', '沟通渠道', '触达渠道'] },
  { key: 'price_quote',     group: 'deal', label: '报价',         synonyms: ['quote', 'quotedprice', 'rate', 'askingprice', 'asking', '报价', '原报价', '开价'] },
  { key: 'payment_amount',  group: 'deal', label: '成交价 / 费用', synonyms: ['price', 'cost', 'fee', 'dealprice', 'finalprice', 'amount', 'paid', 'budget', '价格', '费用', '成交价', '合作费用', '合作价格', '实付', '付款金额', '金额'] },
  { key: 'currency',        group: 'deal', label: '币种',         synonyms: ['currency', 'curr', '币种', '货币'] },
  { key: 'deal_status',     group: 'deal', label: '合作状态',     synonyms: ['status', 'stage', 'progress', 'dealstatus', '状态', '进度', '合作状态', '阶段', '跟进状态'] },
  { key: 'contract_status', group: 'deal', label: '签约状态',     synonyms: ['contract', 'contractstatus', 'signed', '签约', '合同', '签约状态', '合同状态'] },
  { key: 'payment_status',  group: 'deal', label: '付款状态',     synonyms: ['paymentstatus', 'payment', 'paystatus', '付款', '付款状态', '结款', '结款状态', '打款'] },
  { key: 'content_url',     group: 'deal', label: '视频链接',     synonyms: ['videourl', 'videolink', 'video', 'contenturl', 'contentlink', 'postlink', 'deliverable', '视频', '视频链接', '作品链接', '发布链接', '内容链接'] },
  { key: 'contacted_at',    group: 'deal', label: '联系日期',     synonyms: ['date', 'contactdate', 'contacted', 'outreachdate', 'firstcontact', '日期', '联系日期', '联系时间', '建联日期', '首次联系'] },
  { key: 'notes',           group: 'deal', label: '备注',         synonyms: ['notes', 'note', 'remark', 'remarks', 'comment', 'comments', '备注', '说明', '沟通记录'] },
];
const FIELD_BY_KEY = Object.fromEntries(FIELDS.map(f => [f.key, f]));

// ---------------------------------------------------------------------------
// Table parsing

/**
 * Parse pasted spreadsheet text. A copy from Excel / Sheets is tab-separated
 * (cells containing newlines arrive double-quoted); a .csv paste is comma-
 * separated. Picks the delimiter from the header line.
 */
function parseTable(text) {
  const src = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return { headers: [], rows: [], delimiter: '\t' };
  const firstLine = src.split('\n').find(l => l.trim()) || '';
  const delimiter = firstLine.includes('\t') ? '\t' : (firstLine.split(';').length > firstLine.split(',').length ? ';' : ',');

  const records = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') { inQuotes = true; continue; }
    if (ch === delimiter) { row.push(cell); cell = ''; continue; }
    if (ch === '\n') { row.push(cell); records.push(row); row = []; cell = ''; continue; }
    cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); records.push(row); }

  const nonEmpty = records
    .map(r => r.map(c => c.trim()))
    .filter(r => r.some(c => c !== ''));
  if (nonEmpty.length === 0) return { headers: [], rows: [], delimiter };
  const [headers, ...rows] = nonEmpty;
  const width = headers.length;
  return {
    headers,
    rows: rows.map(r => {
      const out = r.slice(0, width);
      while (out.length < width) out.push('');
      return out;
    }),
    delimiter,
  };
}

// ---------------------------------------------------------------------------
// Header mapping

function normalizeHeader(h) {
  return String(h || '').toLowerCase().replace(/[\s_\-/().:：（）#*]+/g, '');
}

/**
 * Map each header column to a field key, or leave it unmapped. Exact synonym
 * matches win; then substring matches (longest synonym first). A field is
 * assigned to at most one column.
 */
function autoMapHeaders(headers) {
  const norm = headers.map(normalizeHeader);
  const mapping = {};
  const used = new Set();

  // Pass 1: exact matches.
  norm.forEach((h, i) => {
    if (!h) return;
    const f = FIELDS.find(f => !used.has(f.key) && f.synonyms.includes(h));
    if (f) { mapping[i] = f.key; used.add(f.key); }
  });

  // Pass 2: substring matches on still-unmapped columns. Only synonyms of 3+
  // chars (2+ for CJK) so "id" / "er" / "wa" don't swallow unrelated headers.
  const candidates = [];
  norm.forEach((h, i) => {
    if (!h || mapping[i] !== undefined) return;
    for (const f of FIELDS) {
      for (const s of f.synonyms) {
        const minLen = /[一-鿿]/.test(s) ? 2 : 3;
        if (s.length >= minLen && h.includes(s)) candidates.push({ i, key: f.key, len: s.length });
      }
    }
  });
  candidates.sort((a, b) => b.len - a.len);
  for (const c of candidates) {
    if (mapping[c.i] !== undefined || used.has(c.key)) continue;
    mapping[c.i] = c.key;
    used.add(c.key);
  }
  return mapping;
}

// ---------------------------------------------------------------------------
// Value normalizers

/** "1.2M" / "350K" / "12万" / "1,200,000" / "1.5 lakh" → integer, or null. */
function parseCount(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().toLowerCase().replace(/,/g, '').replace(/\s+/g, '');
  if (!s) return null;
  const m = s.match(/^(\d+(?:\.\d+)?)(k|m|b|w|万|亿|千|lakh|lac|cr|crore|mn)?/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const mult = {
    k: 1e3, '千': 1e3, m: 1e6, mn: 1e6, b: 1e9, w: 1e4, '万': 1e4, '亿': 1e8,
    lakh: 1e5, lac: 1e5, cr: 1e7, crore: 1e7,
  }[m[2]] || 1;
  return Math.round(n * mult);
}

/** "4.5%" / "0.045" / "4.5" → percent number (4.5), or null. */
function parsePercent(v) {
  const s = String(v ?? '').trim().replace(/,/g, '');
  if (!s) return null;
  const n = parseFloat(s.replace('%', ''));
  if (!Number.isFinite(n)) return null;
  if (!s.includes('%') && n > 0 && n < 1) return Math.round(n * 10000) / 100;
  return n;
}

const CURRENCY_HINTS = [
  { code: 'PKR', re: /pkr|巴基斯坦卢比/i },
  { code: 'INR', re: /inr|₹|印度卢比/i },
  { code: 'USD', re: /usd|us\$|\$|美元|美金|刀/i },
  { code: 'CNY', re: /cny|rmb|¥|人民币/i },
];
// "Rs" / "rupees" is written in both Pakistan and India — resolve by country.
const AMBIGUOUS_RUPEE = /\brs\b\.?|₨|rupees?|卢比/i;

/**
 * "$200" / "PKR 50,000" / "₹5k" / "Rs. 30k" → { amount, currency }, or null.
 * `country` (ISO-2) disambiguates a bare "Rs".
 */
function parseMoney(v, defaultCurrency = null, country = null) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const numMatch = s.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(k|千|w|万|lakh|lac)?/i);
  if (!numMatch) return null;
  const amount = parseCount(numMatch[1] + (numMatch[2] || ''));
  if (amount === null) return null;
  const hit = CURRENCY_HINTS.find(c => c.re.test(s));
  if (hit) return { amount, currency: hit.code };
  if (AMBIGUOUS_RUPEE.test(s)) {
    const byCountry = { PK: 'PKR', IN: 'INR' }[country];
    return { amount, currency: byCountry || defaultCurrency };
  }
  return { amount, currency: defaultCurrency };
}

const COUNTRIES = [
  { code: 'PK', re: /^(pk|pak|pakistan|巴基斯坦|巴铁)$/i },
  { code: 'IN', re: /^(in|ind|india|印度)$/i },
  { code: 'BD', re: /^(bd|bangladesh|孟加拉|孟加拉国)$/i },
  { code: 'US', re: /^(us|usa|united states|美国)$/i },
  { code: 'AE', re: /^(ae|uae|united arab emirates|阿联酋|迪拜)$/i },
  { code: 'GB', re: /^(gb|uk|united kingdom|英国)$/i },
];
/** "Pakistan" / "巴基斯坦" / "pk" → "PK". Unknown values pass through trimmed. */
function normalizeCountry(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const hit = COUNTRIES.find(c => c.re.test(s));
  return hit ? hit.code : s;
}

/**
 * WhatsApp number → E.164-ish digits with "+". Accepts wa.me links, spaces,
 * dashes, and local PK/IN formats when the creator's country is known
 * (03xx-xxxxxxx → +92 3xx…, 10-digit Indian mobiles → +91…).
 */
function normalizeWhatsApp(v, country = null) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const wa = s.match(/wa\.me\/(\+?\d+)/i);
  let digits = (wa ? wa[1] : s).replace(/[^\d+]/g, '');
  if (!digits) return null;
  if (digits.startsWith('+')) return '+' + digits.slice(1).replace(/\D/g, '');
  if (digits.startsWith('00')) return '+' + digits.slice(2);
  if (country === 'PK' && /^03\d{9}$/.test(digits)) return '+92' + digits.slice(1);
  if (country === 'IN' && /^[6-9]\d{9}$/.test(digits)) return '+91' + digits;
  if (/^(92|91)\d{10}$/.test(digits)) return '+' + digits;
  return digits.length >= 8 ? '+' + digits : null;
}

/** First email-looking token in the cell. */
function normalizeEmail(v) {
  const m = String(v ?? '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return m ? m[0].toLowerCase() : null;
}

/** Platform + username from a profile URL. YouTube + Instagram first-class. */
function parseProfileUrl(v) {
  let s = String(v ?? '').trim();
  if (!s) return null;
  if (/^(www\.)?(youtube\.com|youtu\.be|instagram\.com)/i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\.|^m\./, '');
  const segs = u.pathname.split('/').filter(Boolean);
  if (host === 'youtube.com' || host === 'youtu.be') {
    let username = null;
    if (segs[0]?.startsWith('@')) username = segs[0].slice(1);
    else if (['c', 'channel', 'user'].includes(segs[0]) && segs[1]) username = segs[1];
    else if (segs[0] && !['watch', 'shorts', 'playlist'].includes(segs[0])) username = segs[0];
    return { platform: 'youtube', username, url: `https://www.youtube.com/${segs.slice(0, segs[0]?.startsWith('@') ? 1 : 2).join('/')}` };
  }
  if (host === 'instagram.com') {
    const username = segs[0] && !['p', 'reel', 'reels', 'stories'].includes(segs[0]) ? segs[0] : null;
    return { platform: 'instagram', username, url: username ? `https://www.instagram.com/${username}` : u.href };
  }
  if (host.endsWith('tiktok.com')) {
    const username = segs[0]?.startsWith('@') ? segs[0].slice(1) : null;
    return { platform: 'tiktok', username, url: u.href };
  }
  return { platform: 'other', username: segs[segs.length - 1] || host, url: u.href };
}

function normalizePlatform(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (/youtube|yt|油管/.test(s)) return 'youtube';
  if (/instagram|ins|ig/.test(s)) return 'instagram';
  if (/tiktok|抖音/.test(s)) return 'tiktok';
  return s;
}

function normalizeChannel(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (/whats|wa\b|wa$|瓦次/.test(s)) return 'whatsapp';
  if (/mail|邮/.test(s)) return 'email';
  if (/ins|ig|dm|私信/.test(s)) return 'instagram_dm';
  return s;
}

/** Excel serial date, "2026-03-05", "05/03/2026", "3月5日" → "YYYY-MM-DD" or null. */
function normalizeDate(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (/^\d{5}$/.test(s)) { // Excel serial
    const d = new Date(Date.UTC(1899, 11, 30) + parseInt(s, 10) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  let m = s.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/); // DD/MM/YYYY (PK/IN convention)
  if (m) {
    const [a, b] = [parseInt(m[1], 10), parseInt(m[2], 10)];
    const [day, month] = a > 12 ? [a, b] : b > 12 ? [b, a] : [a, b];
    return `${m[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Free-text status → workflow enums
//
// One "status" column in a hand-kept sheet usually encodes the furthest stage
// a deal reached ("已付款" implies signed + published). Each rule sets the
// stage it proves; later stages imply earlier ones.

const STAGES = ['found', 'contacted', 'replied', 'negotiating', 'signed', 'published', 'paid', 'declined'];
const STATUS_RULES = [
  { stage: 'declined',    re: /拒绝|不合作|没兴趣|放弃|失败|黑名单|declin|reject|not interested|no deal|dropped|cancel/i },
  { stage: 'paid',        re: /已付|已结|已打款|付款完成|结款完成|(?<!un)paid\b|settled/i },
  // Note: not bare "已发" — that would swallow "已发送" (= contacted).
  { stage: 'published',   re: /已发布|已上线|视频已发|视频已出|已出视频|published|posted|\blive\b|uploaded/i },
  { stage: 'signed',      re: /已签|签约|确认合作|成交|(?<!un)signed|confirmed|agreed|\bdeal\b/i },
  { stage: 'negotiating', re: /谈价|议价|报价|还价|洽谈|谈判|合同|negotiat|quot|pricing|discuss|contract/i },
  // Lookbehind keeps "未回复 / 没回复 / 待回复" out of replied.
  { stage: 'replied',     re: /(?<![未没待])回复|有回应|replied|responded|interested|感兴趣/i },
  { stage: 'contacted',   re: /已联系|已发送|已触达|未回复|没回|待回复|跟进|contacted|\bsent\b|reached|no reply|follow/i },
];

function parseStage(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const hit = STATUS_RULES.find(r => r.re.test(s));
  return hit ? hit.stage : null;
}

/** Stage (+ optional explicit contract / payment cells) → contacts columns. */
function stageToWorkflow(stage, { contractCell, paymentCell } = {}) {
  const idx = STAGES.indexOf(stage);
  const reached = (s) => stage !== 'declined' && idx >= STAGES.indexOf(s);
  const wf = {
    status: 'draft',
    contract_status: 'none',
    content_status: 'not_started',
    payment_status: 'unpaid',
  };
  if (stage === 'declined') { wf.status = 'replied'; wf.contract_status = 'declined'; }
  else if (reached('replied')) wf.status = 'replied';
  else if (reached('contacted')) wf.status = 'sent';
  if (reached('signed')) wf.contract_status = 'signed';
  else if (stage === 'negotiating') wf.contract_status = 'none';
  if (reached('published')) wf.content_status = 'published';
  if (reached('paid')) wf.payment_status = 'paid';

  const YES = /^(是|yes|y|true|1|✓|✔|√)$/i;
  const NO = /^(否|no|n|false|0|×|✗|-)$|未|没|\bnot\b|\bun/i;

  const cc = String(contractCell ?? '').trim();
  if (cc && !NO.test(cc)) {
    if (YES.test(cc) || parseStage(cc) === 'signed') wf.contract_status = 'signed';
    else if (parseStage(cc) === 'declined') wf.contract_status = 'declined';
    else if (/发|sent/i.test(cc)) wf.contract_status = 'sent';
  }

  const p = String(paymentCell ?? '').trim();
  if (p) {
    if (/待|pending|处理中|processing/i.test(p)) wf.payment_status = 'pending';
    else if (NO.test(p)) wf.payment_status = 'unpaid';
    else if (YES.test(p) || parseStage(p) === 'paid') wf.payment_status = 'paid';
  }
  if (wf.payment_status === 'paid' && wf.contract_status === 'none') wf.contract_status = 'signed';
  if (wf.contract_status === 'signed' && wf.status === 'draft') wf.status = 'replied';
  return wf;
}

// ---------------------------------------------------------------------------
// Row → record

/**
 * @param {string[][]} rows
 * @param {Record<number,string>} mapping colIndex → field key
 * @param {string[]} headers original header text (for `extra` keys)
 * @param {{ defaultPlatform?: string, defaultCurrency?: string, defaultCountry?: string }} opts
 */
function buildRecords(rows, mapping, headers, opts = {}) {
  const { defaultPlatform = 'youtube', defaultCurrency = null, defaultCountry = null } = opts;
  return rows.map((cells, rowIndex) => {
    const raw = {};
    const extra = {};
    cells.forEach((v, i) => {
      const key = mapping[i];
      if (key && FIELD_BY_KEY[key]) {
        if (raw[key] === undefined || raw[key] === '') raw[key] = v;
      } else if (v !== '') {
        extra[headers[i] || `column_${i + 1}`] = v;
      }
    });

    const errors = [];
    const warnings = [];
    const parsedUrl = parseProfileUrl(raw.profile_url);
    if (raw.profile_url && !parsedUrl) warnings.push('profile_url_unparsed');

    const country = normalizeCountry(raw.country) || defaultCountry;
    const platform = normalizePlatform(raw.platform) || parsedUrl?.platform || defaultPlatform;
    const username = (raw.username || '').replace(/^@/, '').trim() || parsedUrl?.username || null;
    const displayName = (raw.display_name || '').trim() || username || null;

    if (!username && !displayName) errors.push('missing_identity');

    const kol = {
      platform,
      username: username || displayName,
      display_name: displayName,
      profile_url: parsedUrl?.url || (raw.profile_url || '').trim() || null,
      followers: parseCount(raw.followers),
      avg_views: parseCount(raw.avg_views),
      engagement_rate: parsePercent(raw.engagement_rate),
      country,
      language: (raw.language || '').trim() || null,
      category: (raw.category || '').trim() || null,
      email: normalizeEmail(raw.email),
      whatsapp: normalizeWhatsApp(raw.whatsapp, country),
    };
    if (raw.email && !kol.email) warnings.push('email_invalid');
    if (raw.whatsapp && !kol.whatsapp) warnings.push('whatsapp_invalid');
    if (raw.followers && kol.followers === null) warnings.push('followers_unparsed');

    const quote = parseMoney(raw.price_quote, defaultCurrency, country);
    const paid = parseMoney(raw.payment_amount, defaultCurrency, country);
    const currency = (raw.currency || '').trim().toUpperCase() || paid?.currency || quote?.currency || defaultCurrency || null;
    const stage = parseStage(raw.deal_status);
    if (raw.deal_status && !stage) warnings.push('status_unrecognized');

    const hasDeal = ['contact_channel', 'price_quote', 'payment_amount', 'deal_status', 'contract_status',
      'payment_status', 'content_url', 'contacted_at', 'notes'].some(k => raw[k]);

    const workflow = stageToWorkflow(stage || (raw.content_url ? 'published' : (raw.contacted_at ? 'contacted' : 'found')), {
      contractCell: raw.contract_status,
      paymentCell: raw.payment_status,
    });
    if (raw.content_url && workflow.content_status === 'not_started') workflow.content_status = 'published';

    const deal = hasDeal ? {
      channel: normalizeChannel(raw.contact_channel) || (kol.whatsapp && !kol.email ? 'whatsapp' : (kol.email ? 'email' : null)),
      price_quote: (raw.price_quote || '').trim() || null,
      payment_amount: paid?.amount ?? null,
      currency,
      content_url: (raw.content_url || '').trim() || null,
      contacted_at: normalizeDate(raw.contacted_at),
      notes: (raw.notes || '').trim() || null,
      stage: stage || null,
      raw_status: (raw.deal_status || '').trim() || null,
      ...workflow,
    } : null;

    return { rowIndex, kol, deal, extra, errors, warnings };
  });
}

/** Counts for the preview header. */
function summarize(records) {
  const out = { total: records.length, valid: 0, invalid: 0, withDeal: 0, byCountry: {}, byPlatform: {}, byStage: {} };
  for (const r of records) {
    if (r.errors.length) { out.invalid++; continue; }
    out.valid++;
    if (r.deal) {
      out.withDeal++;
      const st = r.deal.stage || 'unknown';
      out.byStage[st] = (out.byStage[st] || 0) + 1;
    }
    const c = r.kol.country || 'unknown';
    out.byCountry[c] = (out.byCountry[c] || 0) + 1;
    out.byPlatform[r.kol.platform] = (out.byPlatform[r.kol.platform] || 0) + 1;
  }
  return out;
}

module.exports = {
  FIELDS,
  STAGES,
  parseTable,
  normalizeHeader,
  autoMapHeaders,
  parseCount,
  parsePercent,
  parseMoney,
  normalizeCountry,
  normalizeWhatsApp,
  normalizeEmail,
  parseProfileUrl,
  normalizePlatform,
  normalizeChannel,
  normalizeDate,
  parseStage,
  stageToWorkflow,
  buildRecords,
  summarize,
};
