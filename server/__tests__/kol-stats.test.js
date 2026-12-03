const { test } = require('node:test');
const assert = require('node:assert/strict');
const s = require('../kol-stats');

test('runSummary: reads the step log, adds both LLM costs and both quota uses', () => {
  const r = s.runSummary({
    id: 'r1', created_at: '2026-12-02T11:25:42.679Z', trigger: 'manual', market: 'PK', status: 'done',
    steps: [
      { key: 'search', status: 'done', count: 30, detail: { found: 44, quota_used: 606 } },
      { key: 'contacts', status: 'done', count: 8, detail: { with_email: 8, quota_used: 31 } },
      { key: 'score', status: 'done', detail: { P1: 6, cost_usd: 0.015 } },
      { key: 'draft', status: 'done', detail: { drafted: 8, cost_usd: 0.004 } },
      { key: 'send', status: 'waiting', detail: { queued: 0 } },
    ],
  });
  assert.equal(r.day, '2026-12-02');
  assert.equal(r.new_creators, 30);
  assert.equal(r.with_email, 8);
  assert.equal(r.drafted, 8);
  assert.equal(r.quota, 637);
  assert.ok(Math.abs(r.cost_usd - 0.019) < 1e-9);
});

test('runSummary: a run that failed during search counts no new creators', () => {
  const r = s.runSummary({ id: 'r2', created_at: '2026-12-02', status: 'error', steps: [{ key: 'search', status: 'error', count: 0 }] });
  assert.equal(r.new_creators, 0);
  assert.equal(r.cost_usd, 0);
});

test('dailySeries: buckets by UTC day, oldest first, ignores rows outside the window', () => {
  const now = new Date('2026-12-03T05:00:00Z');
  const rows = s.dailySeries([
    { sent_at: '2026-12-02 10:00:12', reply_at: '2026-12-03T01:00:00Z', intent: 'willing' },
    { sent_at: '2026-12-02 10:03:12', reply_at: null },
    { sent_at: '2026-12-03 00:10:00', reply_at: '2026-12-03 04:00:00', intent: 'decline' },
    { sent_at: '2026-10-01 10:00:00' },
  ], { days: 3, now });
  assert.deepEqual(rows.map(r => r.day), ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.deepEqual(rows.map(r => r.sent), [0, 2, 1]);
  assert.deepEqual(rows.map(r => r.replied), [0, 0, 2]);
  assert.deepEqual(rows.map(r => r.willing), [0, 0, 1]);
});
