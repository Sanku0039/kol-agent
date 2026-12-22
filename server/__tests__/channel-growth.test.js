const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const { createQuota } = require('../youtube-quota');
const { createYouTube } = require('../youtube');
const growth = require('../channel-growth');
const { frozenInput, calibrationReport } = require('../scoring-proposals');

function setup(t, cap = 100) {
  const db = openDb();
  t.after(() => db.close());
  const add = db.raw.prepare(`INSERT INTO channels(id,name,country,url,youtube_id,subscribers,created_at)
    VALUES(?,?,'PK',?,?,900,'2025-01-01')`);
  add.run('a', 'A', 'https://www.youtube.com/@alpha', 'UC1');
  add.run('b', 'B', 'https://youtube.com/@beta/videos', null);
  const clock = { day: 1, week: 1, missing: false, fail: false };
  const now = () => new Date(Date.UTC(2026, 0, clock.day, 12));
  const quota = createQuota({db, now});
  const calls = [];
  const youtube = createYouTube({ apiKey: 'test', quota, fetchImpl: async url => {
    const q = url.searchParams;
    const endpoint = url.pathname.split('/').pop();
    const ids = (q.get('id') || '').split(',');
    const handle = q.get('forHandle');
    calls.push([endpoint, handle]);
    let items;
    if (endpoint === 'channels') {
      if (handle) assert.equal(handle, '@beta');
      items = (handle ? ['UC2'] : ids).map(id => ({ id,
        statistics: { subscriberCount: String(clock.week * 1000), hiddenSubscriberCount: id === 'UC2' },
        contentDetails: { relatedPlaylists: { uploads: id } },
      }));
    } else if (endpoint === 'playlistItems') {
      if (clock.fail) throw Error('network');
      items = Array.from({length: 5}, (_, i) => ({ snippet: { resourceId: { videoId: q.get('playlistId') + '-' + i } } }));
    } else if (endpoint === 'videos') {
      items = ids.map(id => ({ id, snippet: { channelId: clock.missing && id.endsWith('4') ? 'other' : id.split('-')[0],
        publishedAt: '2025-12-23' }, statistics: { likeCount: '5', commentCount: '1', viewCount: String(clock.week * 100 + Number(id.slice(-1))) } }));
    } else throw new Error('unexpected request');
    return { ok: true, json: async () => ({items}) };
  }});
  const config = { youtube: { growthQuota: cap } };
  const tick = () => growth.tick({db, youtube, quota, config}, now);
  return { db, calls, clock, now, tick, quota, config };
}

test('weekly checks batch videos, resolve handles once, keep raw history and compare consecutive complete weeks', async t => {
  const { db, calls, clock, now, tick, quota } = setup(t);
  assert.equal(await tick(), 2);
  const first = now().toISOString();
  assert.equal(quota.status().used, 5);
  assert.equal(growth.asOf(db, 'a', first).median_views, 102);
  assert.equal(growth.asOf(db, 'b', first).subscribers, null);
  clock.day = 7;
  assert.equal(await tick(), 0);
  clock.day = 8;
  clock.week = 2;
  assert.equal(await tick(), 2);
  assert.equal(calls.filter(([, handle]) => handle).length, 1);
  const [a, b] = growth.report(db, 'PK', now().toISOString());
  assert.equal(a.id, 'a');
  assert.equal(a.subscriber_growth, 1);
  assert.equal(a.view_growth, 100 / 102);
  assert.equal(a.potential, true);
  assert.equal(b.potential, true, 'hidden subscribers do not suppress growth');
  assert.equal(b.engagement, 6 / 202);
  assert.equal(growth.asOf(db, 'a', first).subscribers, 1000);
  assert.equal(db.raw.prepare("SELECT subscribers FROM channels WHERE id='a'").get().subscribers, 900);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM channel_observations").get().n, 4);
  clock.day = 15;
  clock.missing = true;
  clock.week = 3;
  await tick();
  const partial = growth.asOf(db, 'a', now().toISOString());
  assert.equal(partial.videos.length, 4);
  assert.equal(partial.view_growth, undefined);
  assert.equal(partial.potential, false);
});

test('B outranks A by views even when A triples its subscriber count, subject to interaction checks', async t => {
  const { db } = setup(t);
  const put = db.raw.prepare(`INSERT INTO channel_observations
    (channel_id, observed_at, youtube_id, status, subscribers, median_views, videos)
    VALUES(?,?,?,'ok',?,?,?)`);
  const day = 86400000;
  const now = Date.now();
  const at = offset => new Date(now + offset * day).toISOString();
  const record = (id, offset, subs, views, likes, comments, spike = false) => {
    const videos = Array.from({ length: 5 }, (_, i) => spike && i === 0
      ? { views: 10 * views, likes: 1, comments: 0 } : { views, likes, comments });
    put.run(id, at(offset), id, subs, views, JSON.stringify(videos));
  };
  for (const id of ['a', 'b']) record(id, -7, 10000, 10000, 200, 20);
  record('a', 0, 30000, 11000, 30, 3);
  record('b', 0, 13000, 25000, 1400, 100);
  const [b, a] = growth.report(db, 'PK', at(0));
  assert.deepEqual([b.id, b.view_growth, b.engagement], ['b', 1.5, 0.06]);
  assert.deepEqual([a.id, a.subscriber_growth, a.engagement], ['a', 2, 0.003]);
  assert.equal(growth.comparePotential({ ...b, subscribers: 1 }, b), 0);
  assert.ok(growth.comparePotential(b, { ...b, engagement: 0.01 }) < 0);
  const ranked = await require('../priority').rankLive(db, [a, b].map(x => ({
    id: x.id, country: 'PK', subscribers: x.subscribers, llm_status: 'done', llm_score: 80,
  })));
  assert.equal(ranked[0].id, 'b');
  record('b', 7, 14000, 65000, 2000, 400, true);
  const flagged = growth.asOf(db, 'b', at(7));
  assert.ok(flagged.alerts.includes('spike'));
  assert.equal(flagged.checks[0].high, true);
  assert.equal(flagged.checks[0].baseline.views, 65000);
  record('b', 14, 16000, 80000, 2200, 430);
  const next = growth.asOf(db, 'b', at(14));
  assert.equal(next.prior_checks[0].id, flagged.checks[0].id);
  assert.equal(next.potential, false);
  assert.equal(flagged.potential, false);
  record('a', 7, 50000, 40000, 900, null);
  const unknown = growth.asOf(db, 'a', at(7));
  assert.equal(unknown.engagement, null);
  assert.equal(unknown.potential, false);
  assert.deepEqual(unknown.alerts, []);
  assert.equal(growth.asOf(db, 'b', at(0)).potential, true);
});

test('weekly quota is shared, survives restart and resumes without duplicating observations', async t => {
  const { db, clock, now, tick, quota, config } = setup(t, 3);
  assert.equal(await tick(), 1);
  assert.equal(quota.status().used, 3);
  assert.equal(await tick(), 0);
  assert.equal(quota.tagged({runId: 'growth-' + quota.status().day, runLimit: 3}, () => quota.canCall('videos').allowed), false);
  assert.ok(quota.canCall('videos').allowed);
  clock.day = 2;
  assert.equal(await tick(), 1);
  assert.equal(growth.report(db, 'PK', now().toISOString()).filter(r => r.at).length, 2);
  clock.day = 15;
  config.youtube.growthQuota = 0;
  assert.equal(await tick(), 0);
  config.youtube.growthQuota = 100;
  clock.fail = true;
  await tick();
  assert.equal(growth.asOf(db, 'b', now().toISOString()).status, 'failed');
  clock.fail = false;
  clock.day++;
  assert.equal(await tick(), 2);
  assert.equal(growth.asOf(db, 'a', now().toISOString()).potential, false);
});

test('backtesting uses the last provably prior scoring input and never the later channel or its new score', async t => {
  const { db } = setup(t);
  const insert = db.raw.prepare(`INSERT INTO score_history(channel_id,status,scored_at,score,input,backfilled)
    VALUES('a','done',?,?,?,?)`);
  const add = (day, score, subs, flag = 0) => insert.run(day, score, JSON.stringify({ messages: [{
    role: 'user', content: '<channel>\nname: A\nsubscribers: ' + subs + '\n</channel>',
  }] }), flag);
  add('2025-01-02', 20, 9000);
  add('2025-01-03', 38, 10000);
  add('2025-01-04', 79, 99000, 1);
  add('2025-01-05', 85, 100000);
  const f = await frozenInput(db, 'a', '2025-01-05');
  assert.equal(f.fields.subscribers, 10000);
  assert.equal(f.stored.score, 38);
  assert.equal(await frozenInput(db, 'a', '2025-01-01'), null);
  assert.equal(await frozenInput(db, 'b', '2025-01-05'), null);
  db.raw.prepare("UPDATE channels SET updated_at='2025-01-06' WHERE id='b'").run();
  assert.equal(await frozenInput(db, 'b', '2025-01-05'), null);
  db.raw.prepare("INSERT INTO scores(channel_id,status,score) VALUES('a','done',99)").run();
  db.raw.prepare(`INSERT INTO placements(id,channel_id,market,goal,tier,quote,snapshot,signed_at,due_at)
    VALUES('x','a','PK','growth','P3',100,'{}','2025-01-05','2025-02-02')`).run();
  const calibration = await calibrationReport(db, {splitAt: '2025-03-01'});
  assert.equal(calibration.tiers.P3.found, 1);
  assert.equal(calibration.tiers.P1.found, 0);
});
