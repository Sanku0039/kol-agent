import { describe, it, expect } from 'vitest';
import { outcomeOf, summarize, byPriority, rateOf, fmtCny, fmtPkr } from './dealStats';

const S = { cny_rate: 41, rates: { PKR: 41, INR: 12, BDT: 17 }, target_cny: 20 };
const deal = (over) => ({ prepay_pkr: 0, paid_pkr: 0, users: 0, payments: [{}], ...over });

describe('rateOf', () => {
  it('uses the deal currency; PKR when missing', () => {
    expect(rateOf(deal({}), S)).toBe(41);
    expect(rateOf(deal({ currency: 'INR' }), S)).toBe(12);
    expect(rateOf(deal({ currency: 'PKR' }), { cny_rate: 40, target_cny: 20 })).toBe(40);
  });
});

describe('outcomeOf', () => {
  it('cost per user in CNY against the fixed target', () => {
    const o = outcomeOf(deal({ prepay_pkr: 2600, paid_pkr: 15400, users: 60 }), S);
    expect(o.cost).toBe(18000);
    expect(o.per_user_local).toBeCloseTo(300);
    expect(o.per_user_cny).toBeCloseTo(7.3, 1);
    expect(o.outcome).toBe('profitable');
    expect(outcomeOf(deal({ prepay_pkr: 40000, paid_pkr: 160000, users: 200 }), S).outcome).toBe('unprofitable');
  });
  it('converts INR with its own rate', () => {
    const o = outcomeOf(deal({ currency: 'INR', paid_pkr: 2400, users: 10 }), S);
    expect(o.cost_cny).toBe(200);
    expect(o.per_user_cny).toBe(20);
    expect(o.outcome).toBe('profitable'); // exactly on the line
  });
  it('no users, no settlements, dead deals', () => {
    expect(outcomeOf(deal({ prepay_pkr: 3000 }), S).outcome).toBe('no_users');
    expect(outcomeOf(deal({ prepay_pkr: 3000, payments: [] }), S).outcome).toBe('pending');
    expect(outcomeOf(deal({ prepay_pkr: 3000, payments: [], outcome: 'dead' }), S).outcome).toBe('no_users');
  });
});

describe('summarize', () => {
  it('adds up in CNY across currencies', () => {
    const s = summarize([
      deal({ prepay_pkr: 4100, paid_pkr: 4100, users: 20 }), // ¥200
      deal({ currency: 'INR', prepay_pkr: 1200, paid_pkr: 1200, users: 10, estimated: true }), // ¥200
      deal({ prepay_pkr: 4100 }), // ¥100, no users
    ], S);
    expect(s.deals).toBe(3);
    expect(s.estimated).toBe(1);
    expect(s.cost_cny).toBe(500);
    expect(s.users).toBe(30);
    expect(s.per_user_cny).toBeCloseTo(16.67, 1);
    expect(s.by_currency).toEqual({ PKR: 12300, INR: 2400 });
    expect(s.currency).toBe(null);
    expect(s.profitable).toBe(2);
    expect(s.no_users).toBe(1);
  });
  it('one currency: also the local cost per user', () => {
    const s = summarize([deal({ paid_pkr: 8200, users: 20 })], S);
    expect(s.currency).toBe('PKR');
    expect(s.per_user_local).toBe(410);
  });
  it('no users at all: no average', () => {
    expect(summarize([], S).per_user_cny).toBe(null);
  });
});

describe('byPriority', () => {
  it('groups only matched creators', () => {
    const g = byPriority([deal({ users: 1, paid_pkr: 100, matched_priority: 'P1' }), deal({ users: 1 })], S);
    expect(Object.keys(g)).toEqual(['P1']);
  });
});

describe('formatting', () => {
  it('money', () => {
    expect(fmtPkr(1234567.8)).toBe('1,234,568');
    expect(fmtCny(7.32)).toBe('¥7.3');
    expect(fmtCny(12345.4)).toBe('¥12,345');
    expect(fmtCny(null)).toBe('-');
  });
});
