const { test } = require('node:test');
const assert = require('node:assert/strict');
const a = require('../kol-agent');

const okSteps = (calls) => Object.fromEntries(a.STEPS.map(k => [k, async (ctx) => {
  calls.push(k);
  return { count: calls.length, detail: { step: k }, pass: { [`${k}_done`]: true } };
}]));

test('executeRun runs the six steps in order, passes context along and logs each one', async () => {
  const calls = [];
  const saves = [];
  const seen = [];
  const steps = okSteps(calls);
  steps.draft = async (ctx) => { seen.push(ctx.search_done && ctx.score_done); calls.push('draft'); return { count: 7 }; };
  const r = await a.executeRun({ steps, save: async (l) => saves.push(JSON.parse(JSON.stringify(l))), ctx: { workspaceId: 'w' } });
  assert.deepEqual(calls, ['plan', 'search', 'contacts', 'score', 'draft', 'send']);
  assert.deepEqual(seen, [true]);
  assert.equal(r.status, 'done');
  assert.ok(r.steps.every(s => s.status === 'done' && s.started_at && s.finished_at));
  assert.equal(r.steps.find(s => s.key === 'draft').count, 7);
  assert.equal(saves[0].status, 'running');
  assert.equal(saves.at(-1).status, 'done');
});

test('an error stops the run, records which step failed and skips the rest', async () => {
  const calls = [];
  const steps = okSteps(calls);
  steps.score = async () => { throw new Error('LLM quota exceeded'); };
  const r = await a.executeRun({ steps, save: async () => {} });
  assert.deepEqual(calls, ['plan', 'search', 'contacts']);
  assert.equal(r.status, 'error');
  assert.equal(r.error, 'score: LLM quota exceeded');
  assert.deepEqual(r.steps.map(s => s.status), ['done', 'done', 'done', 'error', 'skipped', 'skipped']);
});

test('a step can end the run cleanly (nothing new found) and the stop button is honoured between steps', async () => {
  const calls = [];
  const steps = okSteps(calls);
  steps.search = async () => ({ count: 0, detail: { found: 12, duplicates: 12 }, stop: true });
  const r = await a.executeRun({ steps, save: async () => {} });
  assert.equal(r.status, 'done');
  assert.deepEqual(r.steps.map(s => s.status), ['done', 'done', 'skipped', 'skipped', 'skipped', 'skipped']);

  let stop = false;
  const steps2 = okSteps([]);
  steps2.contacts = async () => { stop = true; return { count: 1 }; };
  const r2 = await a.executeRun({ steps: steps2, save: async () => {}, shouldStop: async () => stop });
  assert.equal(r2.status, 'stopped');
  assert.deepEqual(r2.steps.map(s => s.status), ['done', 'done', 'done', 'skipped', 'skipped', 'skipped']);
});

test('cleanAgentSettings defaults to Pakistan keywords and clamps the limits', () => {
  const s = a.cleanAgentSettings({});
  assert.equal(s.market, 'PK');
  assert.deepEqual(s.keywords, a.DEFAULT_KEYWORDS.PK);
  assert.equal(s.max_new, 30);
  assert.equal(a.cleanAgentSettings({ max_new: 999 }).max_new, 100);
  assert.equal(a.cleanAgentSettings({ market: 'IN' }).keywords[0], a.DEFAULT_KEYWORDS.IN[0]);
  assert.deepEqual(a.cleanAgentSettings({ keywords: [' a ', '', 'b'] }).keywords, ['a', 'b']);
  assert.equal(a.estimateQuota(['x', 'y']), 260);
});

test('scheduleDue: once per UTC day, after the hour, never while running', () => {
  const settings = { schedule_enabled: true, schedule_hour_utc: 4 };
  const now = new Date('2026-12-03T05:00:00Z');
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: null, running: false, now }), true);
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: '2026-12-03T04:10:00Z', running: false, now }), false);
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: '2026-12-02T04:10:00Z', running: false, now }), true);
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: null, running: true, now }), false);
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: null, running: false, now: new Date('2026-12-03T03:00:00Z') }), false);
  assert.equal(a.scheduleDue({ settings: { ...settings, schedule_enabled: false }, lastScheduledAt: null, running: false, now }), false);
});

test('scheduleDue after missed days (asleep, server off): one catch-up run, not one per missed day', () => {
  const settings = { schedule_enabled: true, schedule_hour_utc: 4 };
  // Last run on Dec 1; the server comes back on Dec 5 at 09:00 UTC.
  const back = new Date('2026-12-05T09:00:00Z');
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: '2026-12-01T04:05:00Z', running: false, now: back }), true, 'one run now');
  // That run is today's: nothing more today, however many days were missed.
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: '2026-12-05T09:00:30Z', running: false, now: new Date('2026-12-05T09:10:00Z') }), false);
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: '2026-12-05T09:00:30Z', running: false, now: new Date('2026-12-05T23:50:00Z') }), false);
  // Back before the hour: it waits for today's time, it does not run for yesterday.
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: '2026-12-01T04:05:00Z', running: false, now: new Date('2026-12-05T02:00:00Z') }), false);
  // The next day: its own run, after the hour.
  assert.equal(a.scheduleDue({ settings, lastScheduledAt: '2026-12-05T09:00:30Z', running: false, now: new Date('2026-12-06T04:00:00Z') }), true);
});

test('Bangladesh is a market with its own starter keywords', () => {
  const a = require('../kol-agent');
  const s = a.cleanAgentSettings({ market: 'BD' });
  assert.equal(s.market, 'BD');
  assert.ok(s.keywords.includes('bkash earning app'));
  assert.equal(a.cleanAgentSettings({ market: 'US' }).market, 'PK');
});
