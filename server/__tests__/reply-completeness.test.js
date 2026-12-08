// Reply data completeness: reply rates and R1 count only emails whose replies
// were all read (declared periods, an assumption for history, or a live
// reply sync); the rest are listed apart. Reply sync reads with no look-back
// cap, records each inbox's first and last full pass, and is off by default.
const test = require('node:test');
const assert = require('node:assert/strict');
const rc = require('../reply-completeness');
const rs = require('../reply-sync');
const ra = require('../roi-analysis');
const sp = require('../scoring-proposals');
const { setSetting } = require('../settings');
const { openDb } = require('../db');
const { loadConfig } = require('../config');
const { changePoint } = require('../../scripts/reply-completeness');
const { demoConfig, demoDeps, seed } = require('../demo');

const model = (declared = {}, live = {}) => ({
  declared: rc.cleanDeclared({ mailboxes: declared }),
  live: { PK: [], IN: [], BD: [], ...live },
});

test('declared periods: sent_at in [from, to) of the email\'s country mailbox', () => {
  const m = model({ PK: { complete: [{ from: '2026-10-06', to: '2026-10-28' }] } });
  const at = (market, sent_at) => rc.replyComplete(m, { market, sent_at }, 7);
  assert.deepEqual(at('PK', '2026-10-06T00:00:00Z'), { complete: true, source: 'declared' });
  assert.deepEqual(at('PK', '2026-10-27 23:59:59'), { complete: true, source: 'declared' });
  assert.equal(at('PK', '2026-10-28T00:00:00Z').complete, false, 'to is exclusive');
  assert.equal(at('PK', '2026-10-05T23:00:00Z').complete, false);
  assert.equal(at('IN', '2026-10-10T00:00:00Z').complete, false, 'another mailbox');
  assert.equal(at(null, '2026-10-10T00:00:00Z').complete, false, 'no market, no mailbox');
  // Bad periods are dropped, not trusted.
  assert.deepEqual(rc.cleanDeclared({ mailboxes: { PK: { complete: [{ from: 'x', to: '2026-01-01' }, { from: '2026-02-01', to: '2026-01-01' }] } } }).mailboxes.PK, []);
});

test('live: a sync that read the mailbox from before the email until after its window', () => {
  const m = model({}, { BD: [{ key: 'inbox-BD', first_ok_at: '2026-12-10T00:00:00Z', ok_at: '2026-12-20T00:00:00Z' }] });
  const at = (sent_at) => rc.replyComplete(m, { market: 'BD', sent_at }, 7);
  assert.deepEqual(at('2026-12-11T00:00:00Z'), { complete: true, source: 'live' });
  assert.equal(at('2026-12-14T00:00:00Z').complete, false, 'window ends after the last full pass');
  assert.equal(at('2026-12-09T00:00:00Z').complete, false, 'sent before the sync started');
});

test('analysis: incomplete emails stay out of the reply rate (and R1) and are listed apart', async () => {
  const deps = demoDeps(demoConfig({ PORT: '0' }));
  try {
    await seed(deps);
    const { db } = deps;
    const params = await ra.analysisParams(db);
    const sum = (a, f) => ['P1', 'P2', 'P3'].reduce((x, t) => x + f(a.markets.all.tiers[t].funnel), 0);
    const all = ra.analyze(await ra.loadData(db), params);
    const counted = sum(all, f => f.reply.n);
    assert.ok(counted > 0);
    assert.equal(sum(all, f => f.reply_incomplete.sent), 0, 'the demo declares every period complete');
    // Nothing declared, no sync: every email is incomplete.
    await setSetting(db, 'reply_completeness', { assumption: true, mailboxes: {} });
    const none = ra.analyze(await ra.loadData(db), params);
    assert.equal(sum(none, f => f.reply.n), 0);
    assert.equal(sum(none, f => f.reply_incomplete.sent), counted);
    assert.ok(none.notes.includes('reply_rate_counts_complete_reply_data_only'));
    assert.equal(none.reply_completeness.assumption, true);
    // The backtest flags each first email the same way.
    const data = await sp.backtestData(db, {});
    assert.ok(data.sent.length > 0 && data.sent.every(e => e.complete === false));
  } finally { deps.db.close(); }
});

test('backtest: reply rates and P1 − P3 gaps on complete emails; the incomplete ones listed for reference', async () => {
  const deps = demoDeps(demoConfig({ PORT: '0' }));
  try {
    await seed(deps);
    const [v4] = await sp.listProposals(deps.db);
    const h = v4.backtest.halves.test;
    assert.equal(h.sent_complete + h.sent_incomplete, h.sent);
    for (const s of Object.values(h.scorers)) {
      assert.ok(s.reply_by_tier && s.reply_by_tier_incomplete && s.tier_gap);
      assert.equal(['P1', 'P2', 'P3'].reduce((a, t) => a + s.reply_by_tier[t].sent, 0) <= h.sent_complete, true);
    }
    assert.ok('diff' in h.gap_vs_current && 'diff' in h.gap_vs_current_incomplete);
    assert.ok(v4.backtest.channel_scores && Object.keys(v4.backtest.channel_scores).length === v4.backtest.population.channels);
    assert.ok(v4.backtest.notes.some(n => n.startsWith('reply_rates_complete_only')));
  } finally { deps.db.close(); }
});

test('P1 − P3 gap: rates, interval, and the paired difference of two scorers', () => {
  const sent = [];
  for (let i = 0; i < 40; i++) sent.push({ channel_id: `a${i}`, replied: i < 30 }); // scorer A: P1, 75%
  for (let i = 0; i < 40; i++) sent.push({ channel_id: `b${i}`, replied: i < 10 }); // scorer A: P3, 25%
  const a = (cid) => (cid.startsWith('a') ? 80 : 20);
  const same = (cid) => (cid.startsWith('a') ? 80 : 20);
  const g = sp.tierGap(sent, a, { other: same, seed: 3, iterations: 300 });
  assert.equal(g.gap, 0.5);
  assert.ok(g.ci[0] < 0.5 && 0.5 < g.ci[1]);
  assert.equal(g.diff, 0);
  assert.deepEqual(g.diff_ci, [0, 0], 'identical scorers: no difference in any resample');
  assert.equal(sp.tierGap(sent.slice(0, 40), a).gap, null, 'no P3 emails');
});

test('change point: finds an obvious drop, and calls a flat series not significant', () => {
  const day = (d) => Date.parse(`2026-10-${String(d).padStart(2, '0')}T12:00:00Z`);
  const drop = [];
  for (let d = 1; d <= 28; d++) for (let i = 0; i < 4; i++) drop.push({ t: day(d), y: d < 15 ? (i < 2 ? 1 : 0) : (i === 0 && d % 4 === 0 ? 1 : 0) });
  const c = changePoint(drop, { permutations: 200 });
  assert.equal(c.day, '2026-10-15');
  assert.ok(c.p < 0.05);
  const flat = drop.map((x, i) => ({ t: x.t, y: i % 3 === 0 ? 1 : 0 }));
  assert.ok(changePoint(flat, { permutations: 200 }).p > 0.05);
});

test('reply sync: off unless REPLY_SYNC_ENABLED=true; country inboxes come from .env', () => {
  assert.equal(loadConfig({}, {}).replySync.enabled, false);
  const cfg = loadConfig({}, { REPLY_SYNC_ENABLED: 'true', REPLY_GMAIL_PK_USER: 'pk@gmail.com', REPLY_GMAIL_PK_PASS: 'abcd efgh ijkl mnop', REPLY_GMAIL_IN_USER: 'in@gmail.com' });
  assert.equal(cfg.replySync.enabled, true);
  assert.deepEqual(cfg.replyInboxes, { PK: { user: 'pk@gmail.com', pass: 'abcdefghijklmnop' } }, 'IN has no password: left out');
  let ticks = 0;
  const stop = rs.startReplySync({ config: { replySync: { enabled: false } }, db: { query: () => { ticks++; } } }, { everyMs: 1 });
  stop();
  assert.equal(ticks, 0);
});

test('reply sync: no look-back cap, country inboxes read every email of their country, first and last pass recorded, stale after 24 hours', async () => {
  const db = openDb(':memory:');
  const at = '2026-09-01T00:00:00Z';
  // Sent long ago (well over 30 days before the pass), migrated with sender 'env'.
  await db.exec("INSERT INTO channels (id, url, name, country, created_at) VALUES ('ch1', 'u1', 'C1', 'IN', ?)", [at]);
  await db.exec("INSERT INTO emails (id, channel_id, to_email, status, sender_key, sent_at, created_at) VALUES ('e1', 'ch1', 'late@example.com', 'sent', 'env', '2026-09-02 10:00:00', ?)", [at]);
  await setSetting(db, 'outreach', { sender_by_market: { PK: 'env', IN: null, BD: null } });
  const config = {
    smtp: { host: 'smtp.gmail.com', user: 'pk@gmail.com', pass: 'x' },
    replyInboxes: { IN: { user: 'in@gmail.com', pass: 'y' }, PK: { user: 'PK@gmail.com', pass: 'x' } },
    replySync: { enabled: true },
  };
  const seen = [];
  const openInbox = async ({ user }) => ({
    fetchSince: async (since, want) => {
      seen.push({ user, since: since.toISOString() });
      // A reply 80 days after the email: still matched.
      const m = { messageId: 'r1', from: 'late@example.com', subject: 'Re', date: '2026-11-21T00:00:00Z', text: 'yes' };
      return user === 'in@gmail.com' && want(m.from, m.subject) ? [m] : [];
    },
    close: async () => {},
  });
  const base = { db, config, secrets: { decrypt: () => ({}) }, llm: null, openInbox, log: { warn() {}, info() {} } };
  const accounts = await rs.senderAccounts(base);
  assert.deepEqual(accounts.map(a => [a.key, a.markets.sort()]), [['env', ['PK']], ['inbox-IN', ['IN']]], 'the PK inbox is the .env Gmail: read once');
  const r = await rs.syncReplies({ ...base, now: new Date('2026-12-01T00:00:00Z') });
  assert.equal(r.replies, 1);
  assert.ok(seen.every(s => s.since === '2026-09-01T10:00:00.000Z'), 'from a day before the oldest email, not 30 days back');
  assert.equal((await db.queryOne("SELECT status FROM emails WHERE id = 'e1'")).status, 'replied');
  await rs.syncReplies({ ...base, now: new Date('2026-12-02T00:00:00Z') });
  const st = await rs.syncStatus(db);
  assert.deepEqual([st['inbox-IN'].first_ok_at, st['inbox-IN'].ok_at, st['inbox-IN'].markets], ['2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', ['IN']]);
  // 24 hours later than the last full pass: stale, and shown as such.
  let h = await rs.syncHealth(base, new Date('2026-12-02T23:00:00Z'));
  assert.deepEqual(h.stale, []);
  h = await rs.syncHealth(base, new Date('2026-12-03T01:00:00Z'));
  assert.deepEqual(h.stale.sort(), ['env', 'inbox-IN']);
  h = await rs.syncHealth({ ...base, config: { ...config, replySync: { enabled: false } } }, new Date('2026-12-09T00:00:00Z'));
  assert.equal(h.enabled, false);
  assert.deepEqual(h.stale, [], 'no warning while it is off');
  // The live coverage now makes IN emails sent after the first pass complete.
  const m = await rc.loadCompleteness(db);
  assert.equal(m.live.IN.length, 1);
});
