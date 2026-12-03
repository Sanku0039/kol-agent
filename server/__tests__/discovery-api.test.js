const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, fakeYouTube, fakeLlm, promptKind } = require('./helpers');
const { openDb } = require('../db');
const { createQuota } = require('../youtube-quota');

const CHANNELS = [
  { id: 'UCa', title: 'Earn Online PK', description: 'online earning app jazzcash withdrawal proof', country: 'PK', keyword: 'earning', uploads: [{ title: 'New earning app withdraw proof' }] },
  { id: 'UCb', title: 'Free Fire Tips', description: 'free fire diamonds tutorial', country: null, keyword: 'earning', uploads: [{ title: 'FF diamonds' }] },
  { id: 'UCc', title: 'US Vlogs', description: 'daily vlog', country: 'US', keyword: 'earning' },
  { id: 'UCd', title: 'Tiny', description: 'earning', country: 'PK', subs: 200, keyword: 'earning' },
];

let t;
let llm;
before(async () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db });
  llm = fakeLlm((args) => {
    if (promptKind(args) === 'review') {
      const score = args.messages[0].content.includes('Earn Online PK') ? 82 : 40;
      return JSON.stringify({ score, verdict: 'maybe', reasons: ['理由'], risks: [], audience_language: 'urdu', pitch_angle: '切入点' });
    }
    if (promptKind(args) === 'translate') {
      const n = (args.messages[0].content.match(/<titles count="(\d+)"/) || [])[1];
      return JSON.stringify({ description: '描述', titles: Array.from({ length: Number(n) }, (_, i) => `标题${i + 1}`) });
    }
    return '{}';
  });
  t = await startTestApp({ overrides: { db, quota, youtube: fakeYouTube(CHANNELS, { quota }), llm } });
});
after(async () => { await t.close(); });

let searchId;

test('search: runs in the background, filters by market and size, ranks by rule score', async () => {
  const bad = await t.call('POST', '/discovery/searches', { keywords: '', markets: ['PK'] });
  assert.equal(bad.status, 400);
  const r = await t.call('POST', '/discovery/searches', { keywords: 'earning app', markets: ['PK'] });
  assert.equal(r.status, 200);
  searchId = r.body.id;
  await t.deps.tasks.idle();
  const s = await t.call('GET', `/discovery/searches/${searchId}`);
  assert.equal(s.body.search.status, 'complete');
  assert.equal(s.body.search.dropped_outside_market, 1, 'the US channel is dropped');
  assert.deepEqual(s.body.results.map(x => x.channel_name), ['Earn Online PK', 'Free Fire Tips']);
  assert.ok(s.body.results.every(x => x.was_new));
  assert.equal(s.body.results[0].priority_source, 'rule');
  assert.equal(s.body.search.quota_used, 101);
});

test('search again: known channels are hits but not new', async () => {
  const r = await t.call('POST', '/discovery/searches', { keywords: 'earning', markets: ['PK'] });
  await t.deps.tasks.idle();
  const s = await t.call('GET', `/discovery/searches/${r.body.id}`);
  assert.equal(s.body.search.new_channels, 0);
  assert.equal(s.body.results.length, 2);
  assert.ok(s.body.results.every(x => !x.was_new));
  const n = await t.deps.db.queryOne('SELECT COUNT(*) AS n FROM channels');
  assert.equal(n.n, 2);
});

test('review: AI score sets the priority and AI-scored rows rank first', async () => {
  const r = await t.call('POST', `/discovery/searches/${searchId}/review`, {});
  assert.equal(r.body.queued, 2);
  await t.deps.tasks.idle();
  const s = await t.call('GET', `/discovery/searches/${searchId}`);
  const top = s.body.results[0];
  assert.equal(top.channel_name, 'Earn Online PK');
  assert.equal(top.priority, 'P1');
  assert.equal(top.priority_source, 'ai');
  assert.equal(top.llm_verdict, 'strong', 'verdict follows the score, not the model');
  assert.deepEqual(top.recent_titles, ['New earning app withdraw proof']);
  assert.deepEqual(s.body.summary.priorities, { P1: 1, P2: 0, P3: 1, unreviewed: 0 });
  assert.ok(s.body.summary.review.cost_usd > 0);
  // Nothing left to review unless forced.
  assert.equal((await t.call('POST', `/discovery/searches/${searchId}/review`, {})).body.queued, 0);
});

test('translate: one Chinese title per original title', async () => {
  const r = await t.call('POST', `/discovery/searches/${searchId}/translate`, {});
  assert.equal(r.body.queued, 2);
  await t.deps.tasks.idle();
  const s = await t.call('GET', `/discovery/searches/${searchId}`);
  assert.deepEqual(s.body.results[0].evidence_zh, { description: '描述', titles: ['标题1'] });
});

test('presets and search list', async () => {
  const p = await t.call('GET', '/discovery/presets');
  assert.deepEqual(p.body.markets, ['PK', 'IN', 'BD']);
  assert.ok(p.body.keyword_presets.BD.length >= 4);
  const l = await t.call('GET', '/discovery/searches');
  assert.equal(l.body.searches.length, 2);
  assert.equal((await t.call('GET', '/discovery/searches/nope')).status, 404);
});
