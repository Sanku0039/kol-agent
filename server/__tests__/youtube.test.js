const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const { createQuota, pacificDay, keyIdOf } = require('../youtube-quota');
const { createYouTube } = require('../youtube');

test('pacificDay: midnight in Los Angeles, not UTC', () => {
  // 2026-12-03 07:00 UTC is still Dec 2 in Los Angeles (UTC-8).
  assert.equal(pacificDay(new Date('2026-12-03T07:00:00Z')), '2026-12-02');
  assert.equal(pacificDay(new Date('2026-12-03T09:00:00Z')), '2026-12-03');
});

test('quota: booked per day, survives a new instance (restart), refuses past the limit', () => {
  const db = openDb(':memory:');
  let now = new Date('2026-12-03T18:00:00Z');
  const q = createQuota({ db, dailyLimit: 250, now: () => now });
  assert.equal(q.canCall('search').allowed, true);
  q.record('search');
  q.record('channels');
  assert.equal(q.status().used, 101);
  assert.deepEqual(q.status().byEndpoint, { search: 100, channels: 1 });

  const again = createQuota({ db, dailyLimit: 250, now: () => now });
  assert.equal(again.status().used, 101, 'restart keeps the count');
  again.record('search');
  assert.equal(again.canCall('search').allowed, false, '301 > 250');
  assert.equal(again.canCall('channels').allowed, true);

  now = new Date('2026-12-04T18:00:00Z');
  assert.equal(again.status().used, 0, 'new Pacific day starts at 0');
  assert.deepEqual(again.history(10).map(h => h.day), ['2026-12-03']);
  assert.throws(() => q.canCall('comments'), /Unknown/);
});

test('quota: every row names the key it was booked on (a label, or a short hash, never the key)', () => {
  const db = openDb(':memory:');
  const now = () => new Date('2026-12-03T18:00:00Z');
  const secret = 'AIzaFAKE-test-key-0123456789';
  const id = keyIdOf(secret);
  assert.match(id, /^key:[0-9a-f]{8}$/);
  assert.ok(!id.includes(secret.slice(4, 12)));
  assert.equal(keyIdOf(secret, 'kol-agent-gcp'), 'kol-agent-gcp', 'a label wins');
  assert.equal(keyIdOf(''), null);

  db.raw.prepare("INSERT INTO quota_ledger (day, at, endpoint, units) VALUES ('2026-12-03', 'x', 'search', 100)").run(); // before keys were recorded
  const a = createQuota({ db, now, keyId: id });
  a.record('search');
  const b = createQuota({ db, now, keyId: 'kol-agent-gcp' });
  b.record('channels');
  assert.deepEqual(db.raw.prepare('SELECT key_id, units FROM quota_ledger ORDER BY id').all().map(r => [r.key_id, r.units]), [[null, 100], [id, 100], ['kol-agent-gcp', 1]]);
  const st = b.status();
  assert.deepEqual(st.byKey, { unknown: 100, [id]: 100, 'kol-agent-gcp': 1 });
  assert.equal(st.used, 201, 'the daily check counts every key');
});

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url) => {
    calls.push(new URL(url));
    const { status = 200, body } = handler(new URL(url));
    return { ok: status < 400, status, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('a transient metadata failure is retried once and both attempts consume quota', async () => {
  const db = openDb();
  try {
    const quota = createQuota({ db, dailyLimit: 3 });
    let n = 0;
    const f = fakeFetch(() => ++n === 2 ? { body: { items: [] } } : { status: 503, body: {} });
    const yt = createYouTube({ apiKey: 'k', quota, fetchImpl: f });
    await yt.channels(['UC1']);
    assert.equal(quota.status().used, 2);
    await assert.rejects(yt.channels(['UC2']), e => e.code === 'QUOTA_EXHAUSTED');
    assert.equal(quota.status().used, 3);
    assert.equal(f.calls.length, 3);
  } finally { db.close(); }
});

test('youtube: search books 100 units and passes region + language', async () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db });
  const f = fakeFetch(() => ({ body: { items: [{ id: { channelId: 'UC1' } }, { snippet: { channelId: 'UC2' } }] } }));
  const yt = createYouTube({ apiKey: 'k', quota, fetchImpl: f });
  const ids = await yt.search({ q: 'earning app', regionCode: 'PK', relevanceLanguage: 'ur' });
  assert.deepEqual(ids, ['UC1', 'UC2']);
  const u = f.calls[0];
  assert.equal(u.pathname, '/youtube/v3/search');
  assert.equal(u.searchParams.get('type'), 'channel');
  assert.equal(u.searchParams.get('regionCode'), 'PK');
  assert.equal(u.searchParams.get('relevanceLanguage'), 'ur');
  assert.equal(quota.status().used, 100);
});

test('youtube: channels are fetched 50 ids per call', async () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db });
  const f = fakeFetch((u) => ({ body: { items: u.searchParams.get('id').split(',').map(id => ({ id })) } }));
  const yt = createYouTube({ apiKey: 'k', quota, fetchImpl: f });
  const ids = Array.from({ length: 120 }, (_, i) => `UC${i}`);
  const out = await yt.channels(ids);
  assert.equal(out.length, 120);
  assert.equal(f.calls.length, 3);
  assert.equal(quota.status().used, 3);
});

test('youtube: refuses before sending when the quota is gone; API errors surface', async () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db, dailyLimit: 50 });
  const f = fakeFetch(() => ({ body: {} }));
  const yt = createYouTube({ apiKey: 'k', quota, fetchImpl: f });
  await assert.rejects(yt.search({ q: 'x' }), e => e.code === 'QUOTA_EXHAUSTED');
  assert.equal(f.calls.length, 0);

  const bad = createYouTube({ apiKey: 'k', quota: createQuota({ db: openDb(':memory:') }), fetchImpl: fakeFetch(() => ({ status: 400, body: { error: { message: 'API key not valid' } } })) });
  await assert.rejects(bad.channels(['UC1']), /API key not valid/);
  const none = createYouTube({ apiKey: '', quota, fetchImpl: f });
  await assert.rejects(none.search({ q: 'x' }), e => e.code === 'YOUTUBE_NOT_CONFIGURED');
});

test('youtube: playlistItems returns title + description', async () => {
  const db = openDb(':memory:');
  const f = fakeFetch(() => ({ body: { items: [{ snippet: { title: 'T1', description: 'mail me a@b.com', publishedAt: '2026-11-01T00:00:00Z' } }] } }));
  const yt = createYouTube({ apiKey: 'k', quota: createQuota({ db }), fetchImpl: f });
  assert.deepEqual(await yt.playlistItems('UU1', 8), [{ title: 'T1', description: 'mail me a@b.com', published_at: '2026-11-01T00:00:00Z' }]);
  assert.equal(f.calls[0].searchParams.get('maxResults'), '8');
});

test('youtube: videoChannels maps video ids to their channel for 1 unit', async () => {
  const db = openDb(':memory:');
  const quota = createQuota({ db });
  const f = fakeFetch(() => ({ body: { items: [{ id: 'v1', snippet: { channelId: 'UCa' } }, { id: 'v2', snippet: {} }] } }));
  const yt = createYouTube({ apiKey: 'k', quota, fetchImpl: f });
  assert.deepEqual(await yt.videoChannels(['v1', 'v2']), { v1: 'UCa' });
  assert.equal(f.calls[0].pathname.endsWith('/videos'), true);
  assert.equal(quota.status().used, 1);
});
