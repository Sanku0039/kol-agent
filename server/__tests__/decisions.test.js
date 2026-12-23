const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, fakeYouTube, fakeLlm, promptKind, testConfig } = require('./helpers');
const { eligibility } = require('../eligibility');
const { TOPICS } = require('../adjacent');
const { createYouTube } = require('../youtube');
const { videoQuality } = require('../video-quality');
const ranking = require('../ranking');
const { searchEvents, recentR0 } = require('../keyword-agent');
const { processDue } = require('../send-queue');
const { scheduleOutreach } = require('../outreach');

const DAY = 86400000;
const videos = (n = 5) => Array.from({ length: n }, (_, i) => ({
  id: String(i), views: 1000, likes: 30, comments: 5, duration: 'PT8M',
  published: new Date(Date.now() - (3 + i * 3) * DAY).toISOString(),
}));

async function setup(t, { scores = [35], risk = false, trial = false, fail = false } = {}) {
  const keyword = trial ? TOPICS[0].PK : 'core';
  const pool = scores.map((_, i) => ({
    id: 'UC' + i, keyword, title: 'Creator' + i, country: 'PK',
    description: (risk ? 'casino betting' : 'mobile reviews') + ' creator' + i + '@creator.test',
    uploads: [{ title: 'New mobile game' }],
  }));
  const llm = fakeLlm(args => {
    if (args.purpose === 'keyword_agent') return JSON.stringify(args.messages.some(m => m.role === 'assistant')
      ? { tool: 'finish', args: {} }
      : { tool: 'search_adjacent', args: { topic: TOPICS[0].id }, reason: 'Players need app reviews' });
    if (promptKind(args) === 'review') {
      if (fail === 'score') throw Error('invalid response');
      const i = Number(/Creator(\d+)/.exec(args.messages[0].content)?.[1] || 0);
      return JSON.stringify({ score: scores[i], risks: risk ? ['gambling'] : [], reasons: ['fit'] });
    }
    return '{}';
  });
  const config = testConfig({ emailDryRun: true, smtp: { host: 'smtp.invalid', user: 'fake@example.test', pass: 'fake', port: 465 } });
  const app = await startTestApp({ config, overrides: { llm } });
  t.after(() => app.close());
  const { db, quota } = app.deps;
  const youtube = fakeYouTube(pool, { quota });
  if (fail === 'lookup') {
    const original = youtube.channels;
    youtube.channels = (ids, parts) => parts?.includes('contentDetails') ? [] : original(ids, parts);
  }
  app.deps.youtube = youtube;
  await app.call('PUT', '/agent/settings', { market: 'PK', keywords: ['core'], keyword_agent_enabled: trial });
  await app.call('PUT', '/outreach/settings', { send_markets: ['PK'], auto_send_by_market: { PK: true },
    require_review_by_market: { PK: false }, sender_by_market: { PK: 'env' } });
  const run = async () => {
    const r = await app.call('POST', '/agent/runs', { try_adjacent: trial });
    await app.deps.tasks.idle();
    const row = (await app.call('GET', '/agent/runs/' + r.body.id)).body;
    assert.equal(row.status, 'done', row.error);
    return row;
  };
  await run();
  const get = async () => (await app.call('GET', '/decisions/PK')).body;
  const post = async (action, body = {}, expected = 200) => {
    const r = await app.call('POST', '/decisions/PK', { action, goal: 'growth', ...body });
    assert.equal(r.status, expected, JSON.stringify(r.body));
    return r.body;
  };
  const events = async () => [...(await searchEvents(db, 'PK', { P1: 0.4, P2: 0.2, P3: 0.03 })).values()].flat();
  return { app, db, run, llm, get, post, events };
}

test('a brand flag blocks automatic, bulk, manually supplied address, scheduling and last-mile sends', async t => {
  const { app, get, db, llm, post } = await setup(t, { risk: true, scores: [20] });
  const [c] = (await get()).creators;
  assert.equal(c.block, 'brand_safety');
  assert.equal(llm.calls.filter(x => promptKind(x) === 'draft').length, 0);
  assert.equal((await app.call('POST', '/outreach/drafts', {})).body.queued, 0);
  assert.equal((await app.call('POST', '/outreach/channels/' + c.id + '/manual-email', { email: 'new@example.test' })).body.drafting, false);
  await db.exec("INSERT INTO emails(id,channel_id,to_email,body,status,created_at) VALUES('e',?,'new@example.test','Hi','draft','2026-01-01')", [c.id]);
  const q = await scheduleOutreach(app.deps, ['e']);
  assert.equal(q.skipped[0].reason, 'brand_safety');
  const now = new Date();
  await db.exec("UPDATE emails SET status='scheduled',scheduled_at=?,sender_key='env'", [now.toISOString()]);
  let called = false;
  await processDue({ db, mailer: { send() { called = true; } } }, { now });
  assert.equal(called, false);
  assert.equal((await db.queryOne('SELECT status FROM emails')).status, 'draft');
  const review = { id: c.id, fingerprint: c.fingerprint, decision: 'approve', note: 'warning video' };
  assert.equal((await post('review', review, 400)).code, 'RISK');
  await post('review', { ...review, false_positive: true });
  assert.equal(eligibility(db).get(c.id).block, 'p3');
});

test('gambling preserves a high score, queues one private review and accepts an explicit human decision', async t => {
  const { db,get,post,llm } = await setup(t,{ risk:true,scores:[95] });
  const notices = require('../policy-notices');
  const [c] = (await get()).creators;
  assert.equal(c.llm_score,95);
  assert.equal(c.tier,'P1');
  assert.equal(c.gambling,true);
  assert.equal(c.otherRisk,false);
  assert.equal(c.block,'brand_safety');
  assert.match(llm.calls.find(x=>promptKind(x)==='review').system,/do not reduce or cap fit/);
  const review = {id:c.id,decision:'approve',fingerprint:c.fingerprint,note:'Reviewed promotion context'};
  assert.equal((await post('review',review,400)).code,'RISK');
  const count=()=>db.raw.prepare("SELECT COUNT(*) n FROM policy_notices WHERE event LIKE 'gambling:%'").get().n;
  assert.equal(count(),1,'the scoring pipeline queued the alert');
  notices.gamblingReview(db,c.id);
  const messages=[];
  await notices.flush({db,config:{lark:{enabled:true,appId:'mock',appSecret:'mock',openId:'owner'}},
    larkRequest:async(url,opt)=>{
      if(url.includes('im/v1') && opt.body.includes('疑似博彩推广')) messages.push(JSON.parse(opt.body));
      return {ok:true,json:async()=>({code:0,tenant_access_token:'mock'})};
    }});
  assert.equal(messages.length,1);
  assert.equal(messages[0].receive_id,'owner');
  assert.ok(messages[0].content.includes(c.id));
  assert.match(messages[0].content,/疑似博彩推广/);
  assert.doesNotMatch(messages[0].content,/@creator|casino betting/);
  await post('review',{...review,gambling_reviewed:true});
  assert.equal(eligibility(db).get(c.id).block,null);
  notices.gamblingReview(db,c.id);
  assert.equal(count(),1);
  db.raw.prepare("UPDATE scores SET risks='[\"博彩\",\"诈骗\"]' WHERE channel_id=?").run(c.id);
  notices.gamblingReview(db,c.id);
  assert.equal(count(),2);
  const [mixed]=(await get()).creators;
  assert.equal(mixed.block,'brand_safety');
  assert.equal((await post('review',{...review,gambling_reviewed:true,fingerprint:mixed.fingerprint},400)).code,'RISK');
  await post('review',{...review,decision:'reject',fingerprint:mixed.fingerprint});
  notices.gamblingReview(db,c.id);
  assert.equal(count(),2);
  assert.equal(eligibility(db).get(c.id).block,'rejected');
});

test('a gambling signal in a title is held even when the model returns 100 and no risks', async t => {
  const {db,get}=await setup(t,{scores:[100]});
  db.raw.prepare('UPDATE channels SET recent_titles=?').run(JSON.stringify(['本期推广博彩平台']));
  const [c]=(await get()).creators;
  assert.equal(c.llm_score,100);
  assert.equal(c.block,'brand_safety');
  assert.equal(c.gambling,true);
});

test('adjacent review is enforced on bulk generation and invalidated by a changed score', async t => {
  const { app, get, post, db } = await setup(t, { trial: true, scores: [75] });
  const [c] = (await get()).creators;
  assert.equal(c.block, 'adjacent_review');
  const bulk = await app.call('POST', '/outreach/drafts', { channel_ids: [c.id] });
  assert.equal(bulk.body.queued, 0);
  await post('review', { id: c.id, fingerprint: c.fingerprint, decision: 'approve', note: 'Matches audience' });
  assert.equal(eligibility(db).get(c.id).block, null);
  await db.exec('UPDATE scores SET score=74 WHERE channel_id=?', [c.id]);
  assert.equal(eligibility(db).get(c.id).block, 'adjacent_review');
  assert.equal((await post('review', { id: c.id, fingerprint: c.fingerprint, decision: 'approve', note: 'old' }, 400)).code, 'STALE');
});

for (const fail of ['lookup', 'score']) test(fail + ' failure is retried twice then quarantined, never learned as zero', async t => {
  const { db, run, llm, events } = await setup(t, { fail });
  assert.ok((await db.queryOne('SELECT queued_at FROM channels')).queued_at);
  await run();
  await run();
  const data = await events();
  const affected = data.find(e => e.new);
  assert.ok(affected.incomplete);
  assert.equal(affected.r0, null);
  assert.equal(recentR0([affected]).n, 0);
  assert.equal((await db.queryOne('SELECT queued_at FROM channels')).queued_at, null);
  assert.equal((await db.queryOne('SELECT attempts FROM creator_evidence')).attempts, 3);
  if (fail === 'lookup') assert.equal(llm.calls.filter(a => promptKind(a) === 'review').length, 0);
});

test('spike check compares the suspect video only with its peers and never treats hidden counts as zero', () => {
  const stats = [[12000,650,83], [15000,720,95], [11000,580,76], [500000,1200,102], [14000,690,88]];
  const rows = videos().map((v, i) => ({ ...v, views: stats[i][0], likes: stats[i][1], comments: stats[i][2] }));
  const v = videoQuality(rows);
  assert.deepEqual(v.alerts, ['spike']);
  assert.equal(v.checks.length, 1);
  const [x] = v.checks;
  assert.equal(x.high, true);
  assert.equal(x.number, 4);
  assert.equal(x.peers, 4);
  assert.equal(x.baseline.views, 13000);
  assert.equal(x.likes, 1200 / 500000);
  assert.equal(x.comments, 102 / 500000);
  assert.equal(x.baseline.likes, (690 / 14000 + 580 / 11000) / 2);
  assert.equal(x.baseline.comments, (95 / 15000 + 76 / 11000) / 2);
  assert.equal(v.views, 14000, 'the ordinary five-upload score is unchanged');
  rows[3].comments = null;
  const partial = videoQuality(rows).checks[0];
  assert.equal(partial.comments, null);
  assert.equal(partial.high, false);
  rows[3].likes = 25000;
  rows[3].comments = 3600;
  assert.deepEqual(videoQuality(rows).alerts, [], 'a breakout with proportional engagement is not suspicious');
});

test('recent comparable uploads use robust engagement, flag spikes and retain hidden counts as unknown', () => {
  const rows = videos(6);
  rows[0].duration = 'PT10S';
  rows[1].views = 50000;
  const v = videoQuality(rows);
  assert.equal(v.sample.length, 5);
  assert.equal(v.views, 1000);
  assert.equal(v.likes, 0.03);
  assert.deepEqual(v.alerts, ['spike']);
  assert.ok(v.quality > 0 && v.confidence < 100);
  rows[3].likes = null;
  assert.equal(videoQuality(rows).quality, null);
  assert.equal(videoQuality(videos(4)).confidence, null);
  assert.ok(videoQuality([]).views === null);
  assert.deepEqual(videoQuality(videos().map(v => ({ ...v, views: 100000, likes: 1, comments: 0 }))).alerts, ['low_engagement']);
});

test('video statistics are batched and billed per 50 IDs, including missing engagement', async () => {
  let calls = 0;
  const yt = createYouTube({ apiKey: 'fake', quota: { canCall: () => ({ allowed: true }), record: ep => { assert.equal(ep, 'videos'); calls++; } },
    fetchImpl: async url => ({ ok: true, json: async () => ({ items: new URL(url).searchParams.get('id').split(',').map(id =>
      ({ id, statistics: { viewCount: '25', likeCount: '0' } })) }) }) });
  const stats = await yt.videoStats(videos(51).map(v => v.id));
  assert.equal(calls, 2);
  assert.equal(stats.get('0').comments, null);
  assert.equal(stats.get('0').likes, 0);
});

test('P3 blind sampling, budget reservation, maturity, no second batch and zero-result stop', async t => {
  const { get, post, db, events } = await setup(t, { scores: [25, 28], trial: true });
  assert.equal((await events()).find(e => e.adjacent).explorable, true);
  assert.equal((await get()).pool, 2);
  await post('sample', { size: 2 });
  const { creators } = await get();
  for (const c of creators) {
    assert.equal(c.fit, undefined);
    assert.equal(c.score, undefined);
    await post('review', { id: c.id, fingerprint: c.fingerprint, decision: 'approve', note: 'checked uploads' });
  }
  const open = { cap: 10000, limit_cost: 2000 };
  await post('open', open);
  const { batch } = await get();
  const record = c => ({ id: c.id, fingerprint: c.fingerprint, version: 0, quote: 7000, batch_id: batch.id, confirmed: true });
  await post('commit', record(creators[0]));
  assert.equal((await get()).batch.remaining, 3000);
  assert.equal((await post('commit', record(creators[1]), 400)).code, 'OVER_BUDGET');
  await post('seal', { id: batch.id });
  assert.equal((await post('open', open, 400)).code, 'ACTIVE_BATCH');
  const p = (await get()).placements[0];
  const settle = { id: p.id, cost: 7000, users: 0, confirmed: true };
  assert.equal((await post('settle', settle, 400)).code, 'NOT_MATURE');
  await db.exec("UPDATE placements SET due_at='2000-01-01'");
  await post('settle', settle);
  assert.equal((await get()).batch.status, 'paused');
  assert.deepEqual((await get()).funnel, { sampled: 2, approved: 2, contacted: 0, replied: 0, committed: 1, settled: 1 });
  assert.equal(eligibility(db).get(creators[1].id).block, 'paused');
  assert.equal((await post('open', open, 400)).code, 'STOP_LOSS');
  await post('open', { ...open, resume: batch.id, note: 'Test lower cost segment' });
  assert.equal((await get()).batch.status, 'open');
});

test('goal switch reorders shadow features, never changes tier or gives another market permission', async t => {
  const { db, get, post, app } = await setup(t, { scores: [48], trial: true });
  await db.exec('UPDATE creator_evidence SET videos=?', [JSON.stringify(videoQuality(videos()))]);
  const a = (await get()).creators[0];
  await post('goal', { next: 'reach' });
  const b = (await get()).creators[0];
  assert.notEqual(a.score, b.score);
  assert.equal(b.tier, a.tier);
  assert.equal((await app.call('GET', '/decisions/IN')).body.goal, 'growth');
  assert.equal((await app.call('GET', '/decisions/PK', undefined, { auth: false })).status, 401);
});

test('exposure uses final target views, never public views, and counts costs even above the quoted amount', async t => {
  const { get, post, db } = await setup(t, { trial: true, scores: [35] });
  await post('goal', { next: 'reach' });
  const goal = 'reach';
  await post('sample', { goal, size: 1 });
  const [c] = (await get()).creators;
  await post('review', { goal, id: c.id, fingerprint: c.fingerprint, decision: 'approve', note: 'matched' });
  await post('open', { goal, cap: 10000, limit_cost: 2000 });
  const { batch } = await get();
  await post('commit', { goal, quote: 9000, confirmed: true, batch_id: batch.id, id: c.id, version: 0, fingerprint: c.fingerprint });
  await db.exec("UPDATE placements SET due_at='2001-01-01'");
  const [p] = (await get()).placements;
  const result = { goal, id: p.id, confirmed: true, cost: 12000 };
  assert.equal((await post('settle', result, 400)).code, 'RESULT');
  await post('settle', { ...result, views: 10000, contribution: 111.1 }, 400);
  await post('settle', { ...result, views: 10000, contribution: 0 });
  assert.equal((await get()).placements[0].contribution, 0);
  const after = (await get()).batch;
  assert.equal(after.spent, 12000);
  assert.equal(after.unit_cost, 1200);
  assert.equal(after.status, 'paused');
});

test('imports only match the same mature creator, with no duplicate payout in guidance', async t => {
  const { get, post, db } = await setup(t, { scores: [72], trial: true });
  const [c] = (await get()).creators;
  await post('review', { id: c.id, fingerprint: c.fingerprint, decision: 'approve', note: 'good audience' });
  await post('commit', { id: c.id, fingerprint: c.fingerprint, confirmed: true, quote: 10000, version: 0 });
  await db.exec("UPDATE placements SET signed_at='2020-01-01',due_at='2020-02-01'");
  await db.exec(`INSERT INTO deals(id,import_id,market,name,channel_id,tier_at_signing,deal_date,users,paid_pkr,created_at)
    VALUES('imported','file','PK','test',?,'P1','2020-01-02',11,2000,'2020-02-01')`, [c.id]);
  await db.exec("INSERT INTO deal_weeks(id,deal_id,seq,amount_pkr) VALUES('w','imported',1,2000)");
  const [p] = (await get()).placements;
  assert.equal(p.imports.length, 1);
  await post('settle', { id: p.id, confirmed: true, deal_id: 'imported' });
  const after = await get();
  assert.equal(after.placements[0].users, 11);
  assert.equal(after.creators[0].guidance.n, 1);
  assert.equal(after.creators[0].guidance.median, p.imports[0].cost);
});

test('a linked promotion must belong to the creator, is checked before conversion data and never supplies paid views', async t => {
  const { app, db, get, post } = await setup(t, { scores: [76], trial: true });
  const [c] = (await get()).creators;
  await post('review', { id: c.id, fingerprint: c.fingerprint, decision: 'approve', note: 'reviewed' });
  await post('commit', { id: c.id, fingerprint: c.fingerprint, version: 0, confirmed: true, quote: 50000 });
  const [p] = (await get()).placements;
  const video = 'abcdefghijk';
  let channelId = 'wrong';
  let calls = 0;
  app.deps.youtube.videoStats = async ids => {
    calls++;
    return new Map(ids.map(id => [id, { id, channelId, published: new Date().toISOString(), views: 100000, likes: 1, comments: 0 }]));
  };
  const link = () => app.call('POST', '/decisions/PK/video', { id: p.id, video });
  assert.equal((await link()).status, 400);
  channelId = c.youtube_id;
  assert.equal((await link()).status, 200);
  assert.equal(eligibility(db, [c.id]).get(c.id).block, 'promotion_warning');
  const tracked = (await get()).placements[0];
  assert.equal(tracked.promotion.alert, true);
  assert.equal(tracked.users, null);
  assert.equal(tracked.views, null);
  const promotion = require('../promotion');
  await promotion.refresh(db, app.deps.youtube);
  assert.equal(calls, 2);
  await db.exec("UPDATE placements SET promotion=json_set(promotion,'$.at','2020-01-01')");
  await promotion.refresh(db, app.deps.youtube);
  assert.equal(calls, 3);
  await db.exec("UPDATE placements SET feedback=? WHERE id=?", [JSON.stringify({ periods: [{ users: 0 }] }), p.id]);
  assert.equal(eligibility(db, [c.id]).get(c.id).block, null);
});

test('weekly import drives adjacent eligibility before maturity and never changes scores or duplicates cost', async t => {
  const { app, db, get, post } = await setup(t, { scores: [72], trial: true });
  const [c] = (await get()).creators;
  await post('review', { id: c.id, fingerprint: c.fingerprint, decision: 'approve', note: 'good audience' });
  await post('limits', { monthly_cap: 200000, unit_limit: 2000, min_creators: 5 });
  const observation = db.raw.prepare(`INSERT INTO channel_observations(channel_id,observed_at,status,subscribers,videos)
    VALUES(?,?,'partial',?,'[]')`);
  observation.run(c.id, '2020-02-01T00:00:00.000Z', 10000);
  observation.run(c.id, '2099-02-01T00:00:00.000Z', 100000);
  const sign = { id: c.id, fingerprint: c.fingerprint, confirmed: true, quote: 200001, version: 0 };
  assert.equal((await post('commit', sign, 400)).code, 'OVER_BUDGET');
  await post('commit', { ...sign, quote: 60000, contact_source: 'agent' });
  assert.equal((await get()).placements[0].contact_source, 'agent');
  const snap = JSON.parse((await db.queryOne('SELECT snapshot FROM placements')).snapshot);
  assert.equal(snap.growth.subscribers, 10000);
  assert.equal((await get()).placements[0].signed_growth.subscribers, 10000);
  assert.equal(snap.rule_score, c.rule_score);
  assert.equal(snap.llm_score, 72);
  assert.equal(snap.weeks, 4);
  assert.equal(snap.rule_weight, 0);
  await db.exec('UPDATE channels SET rule_score=2 WHERE id=?', [c.id]);
  assert.equal(JSON.parse((await db.queryOne('SELECT snapshot FROM placements')).snapshot).rule_score, c.rule_score);
  await db.exec("UPDATE placements SET signed_at='2021-11-01',due_at='2021-11-29'");
  const deal = await app.call('POST', '/deals', { channel_id: c.id, app_id: 'A100', deal_date: '2021-11-01', prepay: 4100 });
  assert.equal(deal.status, 200);
  const [p] = (await get()).placements;
  const deal_id = p.choices[0].id;
  await post('link_deal', { id: p.id, deal_id: 'mismatch' }, 400);
  await post('link_deal', { id: p.id, deal_id });
  const upload = (row, apply = true) => app.call('POST', '/deals/weekly', {
    file_name: 'week.csv', data: Buffer.from('APP ID,weekly\nA100,"' + row + '"').toString('base64'), apply,
  });
  const first = '11.7——14350（10people+100share earning）';
  await upload(first, false);
  assert.equal((await get()).placements[0].feedback.periods.length, 0);
  assert.equal((await upload(first)).status, 200);
  const held = (await get()).placements[0];
  assert.equal(held.feedback.paused, true);
  assert.equal(held.feedback.periods[0].cpa, 4500);
  assert.equal(eligibility(db, [c.id]).get(c.id).block, 'creator_cost');
  assert.equal(held.settled_at, null);
  const second = '11.14——2050（20people+140share earning）';
  await upload(second);
  await upload(second);
  const next = (await get()).placements[0];
  assert.equal(next.feedback.periods.length, 2);
  assert.equal(next.feedback.periods[1].cpa, 2500);
  assert.equal(next.feedback.periods[1].recovered, true);
  assert.equal(next.accrued, 50000);
  assert.equal(eligibility(db, [c.id]).get(c.id).block, null);
  await post('settle', { id: p.id, confirmed: true, deal_id });
  const final = await get();
  assert.equal(final.placements[0].users, 20);
  assert.equal(final.placements[0].cost, 50000);
  assert.equal(final.creators[0].fit, c.fit);
  assert.equal(final.creators[0].block, null);
  assert.equal(final.policy.notices.filter(n => n.level === 'critical').length, 0);
});

test('repeat deals cannot supply both training and validation for a single creator', () => {
  const rows = Array.from({ length: 35 }, (_, i) => ({
    channel_id: 'same', features: [50, 70, 90], signed_at: String(100 + i), settled_at: String(101 + i), cost: 100, users: i,
  }));
  assert.deepEqual(ranking.propose(rows, [50, 30, 20]), { n: 1 });
});

test('time split, approval, tier isolation, keyword feedback and rollback', async t => {
  const { db, get, post } = await setup(t, { scores: [60], trial: true });
  const [c] = (await get()).creators;
  for (let i = 0; i < 20; i++) {
    const channel = i === 0 ? c.id : 'creator-' + i;
    if (i) await db.exec("INSERT INTO channels(id,url,name,country,created_at) VALUES(?,?,?,'PK','2020-01-01')", [channel, channel, channel]);
    const features = i % 2 ? [46, 60, 90] : [68, 40, 90];
    const at = new Date(Date.UTC(2021, i, 1)).toISOString();
    const end = new Date(Date.UTC(2021, i, 29)).toISOString();
    await db.exec(`INSERT INTO placements(id,channel_id,market,tier,goal,quote,snapshot,signed_at,due_at,cost,users,settled_at)
      VALUES(?,?,'PK','P2','growth',1000,?,?,?,1000,?,?)`, [String(i), channel, JSON.stringify({ features, keyword: 'apps' }), at, end, i % 2 ? 20 : 1, end]);
  }
  const w = (await get()).weights[1];
  assert.ok(w.proposal && w.after > w.before);
  const body = { tier: 'P2', version: 0, weights: w.proposal };
  await post('approve_weights', body);
  const state = await get();
  assert.equal(state.weights[0].version, 0);
  assert.equal(state.weights[1].version, 1);
  assert.equal(state.weights[1].n, 0);
  assert.equal((await ranking.keywordFeedback(db, 'PK')).observed[0].n, 20);
  await post('rollback', { tier: 'P2', version: 1 });
  assert.equal((await get()).weights[1].version, 0);
});
