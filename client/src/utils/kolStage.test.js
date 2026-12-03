import { describe, it, expect } from 'vitest';
import { stageOf, funnelOf, cpiByCurrency, toCsv } from './kolStage';

const item = (contact, extra = {}) => ({ email: 'a@b.c', contacts_checked: true, contact, ...extra });

describe('stageOf', () => {
  it('takes the furthest stage reached', () => {
    expect(stageOf(item({ status: 'replied', contacted_at: 'x', cooperated_at: 'y' }))).toBe('cooperated');
    expect(stageOf(item({ status: 'replied', contacted_at: 'x' }))).toBe('contacted');
    expect(stageOf(item({ status: 'replied', reply_analysis: { intent: 'willing' } }))).toBe('willing');
    expect(stageOf(item({ status: 'replied', reply_analysis: { intent: 'decline' } }))).toBe('replied');
    expect(stageOf(item({ status: 'delivered' }))).toBe('sent');
    expect(stageOf(item({ status: 'scheduled' }))).toBe('queued');
    expect(stageOf(item({ status: 'draft' }))).toBe('draft');
  });
  it('falls back to what we know about contacts', () => {
    expect(stageOf(item(null))).toBe('has_email');
    expect(stageOf({ email: null, contacts_checked: true, contact: null })).toBe('need_manual');
    expect(stageOf({ email: null, contacts_checked: false, contact: null })).toBe('unchecked');
  });
});

describe('funnelOf', () => {
  it('counts later stages in the earlier ones', () => {
    const f = funnelOf([
      item({ status: 'replied', contacted_at: 'x', cooperated_at: 'y' }),
      item({ status: 'replied', reply_analysis: { intent: 'willing' } }),
      item({ status: 'sent' }),
      item({ status: 'draft' }),
      { email: null, whatsapp: '923001234567', contacts_checked: true, contact: null },
      { email: null, whatsapp: null, contacts_checked: true, contact: null },
    ]);
    expect(f).toEqual({ found: 6, reachable: 5, sent: 3, replied: 2, willing: 2, contacted: 1, cooperated: 1 });
  });
});

describe('cpiByCurrency', () => {
  it('only counts deals with known installs, per currency', () => {
    const r = cpiByCurrency([
      { price: 10000, currency: 'PKR', installs: 200 },
      { price: 20000, currency: 'PKR', installs: null },
      { price: 50, currency: 'USD', installs: 0 },
      { price: null, currency: 'USD', installs: 99 },
    ]);
    const pkr = r.find(g => g.currency === 'PKR');
    expect(pkr).toMatchObject({ deals: 2, spend: 30000, installs: 200, cpi: 50 });
    expect(r.find(g => g.currency === 'USD')).toMatchObject({ deals: 1, cpi: null });
  });
});

describe('toCsv', () => {
  it('quotes commas, quotes and newlines, and starts with a BOM', () => {
    const csv = toCsv([['name', 'note'], ['Earn, PK', 'say "hi"\nok']]);
    expect(csv.charCodeAt(0)).toBe(0xFEFF);
    expect(csv.slice(1)).toBe('name,note\r\n"Earn, PK","say ""hi""\nok"');
  });
});

describe('markets', () => {
  it('are exactly Pakistan, India and Bangladesh; anything else has no market', async () => {
    const { MARKETS, marketOf, countryKey } = await import('./kolStage');
    expect(MARKETS).toEqual(['PK', 'IN', 'BD']);
    expect(marketOf('BD')).toBe('BD');
    expect(marketOf('US')).toBeNull();
    expect(marketOf(null)).toBeNull();
    expect(countryKey(null)).toBe('other');
  });
});
