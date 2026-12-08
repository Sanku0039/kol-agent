// Agent searches go through a keyword's result pages: each search fetches
// the page its cursor points at, and the cursor moves on only with the hits.
const test = require('node:test');
const assert = require('node:assert/strict');
const agent = require('../agent');
const ch = require('../channels');
const cursors = require('../search-cursors');
const { searchChannels } = require('../youtube-discovery');
const { keywordAgentAnswer } = require('../demo-data');
const { startTestApp, fakeYouTube, fakeLlm, promptKind } = require('./helpers');

const REVIEW = JSON.stringify({ score: 72, reasons: ['r'], risks: [], audience_language: 'urdu', pitch_angle: 'p' });
const chans = (keyword, n) => Array.from({ length: n }, (_, i) => ({
  id: `UC${keyword.replace(/\W/g, '')}${i}`, title: `${keyword} ${i}`, country: 'PK', keyword, description: `mail ${keyword.replace(/\W/g, '')}${i}@creators.test`,
}));
const KW = 'earning pages';

async function app(youtubeOpts = {}) {
  const t = await startTestApp({ overrides: { llm: fakeLlm(() => REVIEW) } });
  t.deps.youtube = fakeYouTube(chans(KW, 5), { quota: t.deps.quota, pageSize: 2, ...youtubeOpts });
  await agent.saveAgentSettings(t.deps.db, { market: 'PK', keywords: [KW], max_new: 30 });
  const run = async () => {
    const r = await agent.startRun(t.deps, 'manual', 'PK');
    await r.done;
    return agent.runRow(await t.deps.db.queryOne('SELECT * FROM agent_runs WHERE id = ?', [r.id]));
  };
  const pagesBooked = () => t.deps.db.raw.prepare("SELECT page FROM quota_ledger WHERE endpoint = 'search' AND keyword = ? ORDER BY id").all(KW).map(r => r.page);
  return { t, db: t.deps.db, run, pagesBooked };
}

test('paging: each run of a keyword fetches the next page, the last page wraps to the first, the ledger records the page', async () => {
  const { t, db, run, pagesBooked } = await app();
  try {
    assert.deepEqual(cursors.cursorOf(db, 'PK', KW), { page: 1, token: null });
    const found = [];
    for (let i = 0; i < 4; i++) {
      const r = await run();
      assert.equal(r.status, 'done', JSON.stringify(r.steps[1]));
      found.push(r.steps[1].detail.new);
    }
    // 5 channels, 2 a page: pages 1, 2, 3 (one channel), then page 1 again (all seen).
    assert.deepEqual(t.deps.youtube.calls.pages.map(x => x[1]), [null, 't2', 't3', null]);
    assert.deepEqual(pagesBooked(), [1, 2, 3, 1]);
    assert.deepEqual(found, [2, 2, 1, 0], 'every page brings its own channels');
    const row = db.raw.prepare('SELECT page, page_token, run_id FROM search_cursors WHERE market = ? AND keyword = ?').get('PK', KW);
    assert.deepEqual({ page: row.page, token: row.page_token }, { page: 2, token: 't2' });
  } finally { await t.close(); }
});

test('paging: a run that fails after the search but before the hits are stored does not move the cursor', async () => {
  const { t, db, run, pagesBooked } = await app();
  const upsert = ch.upsertChannels;
  try {
    await run();
    assert.equal(cursors.cursorOf(db, 'PK', KW).page, 2);
    ch.upsertChannels = async () => { throw new Error('disk full'); };
    const failed = await run();
    assert.equal(failed.status, 'error');
    assert.equal(cursors.cursorOf(db, 'PK', KW).page, 2, 'page 2 was fetched but not stored: it is fetched again');
    ch.upsertChannels = upsert;
    const ok = await run();
    assert.equal(ok.status, 'done');
    assert.deepEqual(pagesBooked(), [1, 2, 2]);
    assert.equal(ok.steps[1].detail.new, 2, 'page 2\'s channels are not lost');
    assert.equal(cursors.cursorOf(db, 'PK', KW).page, 3);
    // The failed run's search has no stored hits: it is no event for R0 or saturation.
    const kwa = require('../keyword-agent');
    const events = await kwa.searchEvents(db, 'PK', { P1: 0, P2: 0, P3: 0 });
    assert.deepEqual(events.get(KW).map(e => e.page).sort(), [1, 2]);
    assert.ok(!events.get(KW).some(e => e.run_id === failed.id));
  } finally {
    ch.upsertChannels = upsert;
    await t.close();
  }
});

test('paging: a page token YouTube refuses sends the keyword back to the first page', async () => {
  const { t, db, run, pagesBooked } = await app({ badTokens: ['t2'] });
  try {
    await run();
    const r = await run();
    assert.match(r.steps[1].error || '', /invalid page token/i, 'the run says why');
    assert.deepEqual(cursors.cursorOf(db, 'PK', KW), { page: 1, token: null });
    await run();
    assert.deepEqual(t.deps.youtube.calls.pages.map(x => x[1]), [null, 't2', null]);
    assert.deepEqual(pagesBooked(), [1, 2, 1]);
  } finally { await t.close(); }
});

test('paging: with the keyword agent on, both arms page, and every move lands with its hits', async () => {
  const llm = fakeLlm((args) => {
    if (String(args.system).includes('YouTube search keywords for an influencer-marketing agent')) return JSON.stringify(keywordAgentAnswer(args.messages));
    if (promptKind(args) === 'review') return REVIEW;
    return '{}';
  });
  const t = await startTestApp({ overrides: { llm } });
  try {
    const { db, quota } = t.deps;
    t.deps.youtube = fakeYouTube([...chans('earning one', 5), ...chans('mobile se paise kamao', 5), ...chans('agent listed', 5)], { quota, pageSize: 2 });
    await agent.saveAgentSettings(db, {
      market: 'PK', keywords: ['earning one'], markets: { PK: { fixed: ['earning one'], agent: ['agent listed'] } },
      max_new: 40, keyword_agent_enabled: true, run_quota_budget: 1000,
    });
    const once = async () => {
      const r = await agent.startRun(t.deps, 'manual', 'PK');
      await r.done;
      return agent.runRow(await db.queryOne('SELECT * FROM agent_runs WHERE id = ?', [r.id]));
    };
    const r1 = await once();
    assert.equal(r1.status, 'done', JSON.stringify(r1.steps.map(s => [s.key, s.status, s.error])));
    const plan = r1.steps[0].detail;
    assert.deepEqual(plan.searched.slice(0, 2).map(x => [x.keyword, x.by, x.page]), [['agent listed', 'code', 1], ['mobile se paise kamao', 'model', 1]]);
    assert.ok(plan.searched.every(x => x.page === 1));
    assert.deepEqual(r1.steps[1].detail.arms.fixed.pages, { 'earning one': 1 });
    for (const k of ['earning one', 'agent listed', 'mobile se paise kamao']) assert.equal(cursors.cursorOf(db, 'PK', k).page, 2, k);
    const r2 = await once();
    assert.equal(r2.steps[0].detail.searched.find(x => x.keyword === 'agent listed').page, 2, 'the agent list keyword goes a page deeper');
    assert.deepEqual(r2.steps[1].detail.arms.fixed.pages, { 'earning one': 2 });
    const pages = db.raw.prepare("SELECT keyword, page FROM quota_ledger WHERE endpoint = 'search' AND run_id = ? ORDER BY id").all(r2.id).map(x => [x.keyword, x.page]);
    assert.ok(pages.some(([k, p]) => k === 'earning one' && p === 2));
  } finally { await t.close(); }
});

test('paging: the Discovery page\'s searches stay on the first page and leave no cursor', async () => {
  const t = await startTestApp();
  try {
    const youtube = fakeYouTube(chans(KW, 5), { quota: t.deps.quota, pageSize: 2 });
    const res = await searchChannels(youtube, { keywords: [KW], markets: ['PK'] });
    assert.equal(youtube.calls.pages.length, 0, 'search(), not searchPage()');
    assert.equal(res.channels.length, 5);
    assert.deepEqual(res.pages, []);
    assert.equal(t.deps.db.raw.prepare('SELECT COUNT(*) AS n FROM search_cursors').get().n, 0);
  } finally { await t.close(); }
});
