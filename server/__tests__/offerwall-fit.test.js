const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scoreChannel, KEYWORD_PRESETS } = require('../offerwall-fit');

test('a Pakistani online-earning channel in the size sweet spot scores high', () => {
  const r = scoreChannel({
    title: 'Ali Earning Tips',
    description: 'Online earning in Pakistan without investment. JazzCash / Easypaisa withdraw proof. Ghar baith kar paise kamao.',
    country: 'PK',
    subscribers: 180_000,
    avgViews: 40_000,
  });
  assert.ok(r.score >= 85, `expected >= 85, got ${r.score}`);
  assert.deepEqual(r.flags, []);
  assert.ok(r.reasons.includes('country PK'));
  assert.ok(r.reasons.includes('online earning'));
  assert.ok(r.reasons.includes('wallets / payouts'));
  assert.ok(r.reasons.includes('Roman Urdu/Hindi'));
});

test('Hindi script and Indian payout apps are recognized', () => {
  const r = scoreChannel({
    title: 'पैसे कैसे कमाए',
    description: 'UPI earning app review, Paytm cash',
    country: 'IN',
    subscribers: 60_000,
    avgViews: 9_000,
  });
  assert.equal(r.breakdown.language, 10);
  assert.ok(r.breakdown.topic >= 18);
  assert.equal(r.breakdown.market, 30);
});

test('a channel outside the target markets is flagged and scores low', () => {
  const r = scoreChannel({ title: 'Make money online', description: 'side income tips', country: 'US', subscribers: 300_000, avgViews: 50_000 });
  assert.ok(r.flags.includes('outside_market:US'));
  assert.equal(r.breakdown.market, 0);
});

test('missing country gets partial market credit, not zero', () => {
  const r = scoreChannel({ title: 'Tech review', country: '', subscribers: 50_000 });
  assert.equal(r.breakdown.market, 12);
});

test('gambling requires review without a score penalty, independent scam flags still apply', () => {
  const safe = scoreChannel({ title: 'Earning app review', description: 'online earning', country: 'PK', subscribers: 100_000, avgViews: 20_000 });
  const risky = scoreChannel({ title: 'Earning app review', description: 'online earning + aviator betting trick', country: 'PK', subscribers: 100_000, avgViews: 20_000 });
  assert.ok(risky.flags.includes('gambling_review'));
  assert.equal(safe.score, risky.score);
  const mixed = scoreChannel({title:'Earning app review',description:'online earning + casino scam',country:'PK',subscribers:100_000,avgViews:20_000});
  assert.ok(mixed.flags.includes('brand_safety'));
  assert.equal(safe.score - mixed.score, 40);
});

test('dead channels (views far below subs) are flagged', () => {
  const r = scoreChannel({ title: 'Earning', country: 'PK', subscribers: 1_000_000, avgViews: 5_000 });
  assert.ok(r.flags.includes('low_views'));
  assert.equal(r.breakdown.activity, 0);
});

test('score is clamped to 0–100', () => {
  const r = scoreChannel({ title: 'casino hack scam', country: 'US', subscribers: 0 });
  assert.equal(r.score, 0);
});

test('custom markets override the PK/IN default', () => {
  const r = scoreChannel({ title: 'x', country: 'BD', subscribers: 20_000 }, { markets: ['BD'] });
  assert.equal(r.breakdown.market, 30);
});

test('keyword presets exist for both markets', () => {
  assert.ok(KEYWORD_PRESETS.PK.length >= 4);
  assert.ok(KEYWORD_PRESETS.IN.length >= 4);
});

test('Bangladesh: BD is a target market, Bengali script and bKash count', () => {
  const { scoreChannel } = require('../offerwall-fit');
  const r = scoreChannel({ title: 'Taka Income Tips', description: 'বিকাশে টাকা ইনকাম করুন - bKash earning app review', country: 'BD', subscribers: 50000 });
  assert.equal(r.breakdown.market, 30);
  assert.equal(r.breakdown.language, 10);
  assert.ok(r.reasons.includes('wallets / payouts'));
});
