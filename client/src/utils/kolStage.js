// Shared by the KOL database, ROI and outreach pages: where each creator
// found by the agent stands, and the money maths on the deals.

// The only markets we work in. Unknown / elsewhere = no market (null).
export const MARKETS = ['PK', 'IN', 'BD'];
export const marketOf = (country) => (MARKETS.includes(country) ? country : null);
/** i18n key suffix for a country label: a market, or "other" (unknown). */
export const countryKey = (country) => marketOf(country) || 'other';
export const TIERS = ['P1', 'P2', 'P3'];

// Furthest stage reached, most advanced first. A creator who replied and
// then agreed on WhatsApp is "cooperated", not "replied".
export const STAGES = [
  'cooperated', 'contacted', 'willing', 'replied', 'sent', 'queued', 'failed',
  'draft', 'has_email', 'need_manual', 'unchecked',
];

export const STAGE_BADGE = {
  cooperated: 'badge-green', contacted: 'badge-green', willing: 'badge-purple', replied: 'badge-purple',
  sent: 'badge-gray', queued: 'badge-orange', failed: 'badge-red', draft: 'badge-orange',
  has_email: 'badge-gray', need_manual: 'badge-gray', unchecked: 'badge-gray',
};

const SENT = ['sent', 'delivered', 'opened'];
// needs_check: the sending was cut off and a person has yet to look in Gmail.
const QUEUED = ['scheduled', 'pending', 'sending', 'needs_check'];

export function stageOf(item) {
  // A deal in the imported work log means we already work together.
  if (item.deal) return 'cooperated';
  const c = item.contact;
  if (c) {
    if (c.cooperated_at) return 'cooperated';
    if (c.contacted_at) return 'contacted';
    if (c.status === 'replied') return c.reply_analysis?.intent === 'willing' ? 'willing' : 'replied';
    if (SENT.includes(c.status)) return 'sent';
    if (QUEUED.includes(c.status)) return 'queued';
    if (c.status === 'failed') return 'failed';
    if (c.status === 'draft') return 'draft';
  }
  if (item.email) return 'has_email';
  if (item.contacts_checked) return 'need_manual';
  return 'unchecked';
}

// Reached-at-least checks for the funnel: a cooperated creator also counts
// as sent, replied and contacted.
const rank = Object.fromEntries(STAGES.map((s, i) => [s, i]));
export const reached = (item, stage) => rank[stageOf(item)] <= rank[stage];

/** Funnel counts for a list of creators. */
export function funnelOf(items) {
  const has = (s) => items.filter(i => reached(i, s)).length;
  return {
    found: items.length,
    reachable: items.filter(i => i.email || i.whatsapp).length,
    sent: has('sent'),
    replied: has('replied'),
    // "willing" is the AI's read of the reply; anyone we're already talking
    // to on WhatsApp / Telegram was willing too, whatever the AI said.
    willing: items.filter(i => ['willing', 'contacted', 'cooperated'].includes(stageOf(i))).length,
    contacted: has('contacted'),
    cooperated: has('cooperated'),
  };
}

/**
 * Cost per install by currency, over deals whose price is known. Only deals
 * that also have installs count towards CPI; mixing currencies would make
 * the number meaningless, so each currency gets its own.
 */
export function cpiByCurrency(deals) {
  const by = {};
  for (const d of deals) {
    if (d.price == null) continue;
    const cur = d.currency || 'USD';
    const g = by[cur] || (by[cur] = { currency: cur, deals: 0, spend: 0, installs: 0, measured: 0, measured_spend: 0 });
    g.deals++;
    g.spend += Number(d.price);
    if (d.installs != null) {
      g.measured++;
      g.measured_spend += Number(d.price);
      g.installs += Number(d.installs);
    }
  }
  return Object.values(by).map(g => ({ ...g, cpi: g.installs > 0 ? g.measured_spend / g.installs : null }));
}

/** RFC 4180 CSV with a BOM so Excel opens Chinese / Urdu text correctly. */
export function toCsv(rows) {
  const cell = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n');
}

export function downloadCsv(filename, rows) {
  const blob = new Blob([toCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function fmtMoney(n, currency) {
  if (n == null || !Number.isFinite(Number(n))) return '-';
  const v = Number(n);
  return `${currency || ''} ${v.toLocaleString(undefined, { maximumFractionDigits: v < 10 ? 2 : 0 })}`.trim();
}

/** "Auto-send on: India", or that it is off everywhere. */
export function autoSendText(settings, t) {
  const on = MARKETS.filter(m => settings.auto_send_by_market?.[m]);
  return on.length ? t('outreach.auto_on', { list: on.map(m => t(`outreach.country_${m}`)).join('、') }) : t('outreach.auto_off');
}
