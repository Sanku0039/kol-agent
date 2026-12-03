const { test } = require('node:test');
const assert = require('node:assert/strict');
const p = require('../priority');

test('tierOf uses the 70 / 45 bands', () => {
  assert.equal(p.tierOf(100), 'P1');
  assert.equal(p.tierOf(70), 'P1');
  assert.equal(p.tierOf(69), 'P2');
  assert.equal(p.tierOf(45), 'P2');
  assert.equal(p.tierOf(44), 'P3');
  assert.equal(p.tierOf(0), 'P3');
});

test('priorityOf prefers the AI score and falls back to the rule score', () => {
  assert.deepEqual(
    p.priorityOf({ llm_status: 'done', llm_score: 22, relevance_score: 90 }),
    { priority: 'P3', priority_score: 22, priority_source: 'ai' }
  );
  // pending / error / missing review → rule score
  assert.deepEqual(
    p.priorityOf({ llm_status: 'error', llm_score: null, relevance_score: 77.4 }),
    { priority: 'P1', priority_score: 77, priority_source: 'rule' }
  );
  assert.equal(p.priorityOf({}).priority, 'P3');
});

test('rankCandidates puts AI-scored rows first, then score, then subscribers', () => {
  const ranked = p.rankCandidates([
    { id: 'rule-high', relevance_score: 95, subscribers: 1 },
    { id: 'ai-low', llm_status: 'done', llm_score: 30, relevance_score: 90 },
    { id: 'ai-mid-small', llm_status: 'done', llm_score: 60, subscribers: 10 },
    { id: 'ai-mid-big', llm_status: 'done', llm_score: 60, subscribers: 500 },
  ]);
  assert.deepEqual(ranked.map(r => r.id), ['ai-mid-big', 'ai-mid-small', 'ai-low', 'rule-high']);
  assert.deepEqual(p.summarizePriorities(ranked), { P1: 0, P2: 2, P3: 1, unreviewed: 1 });
});
