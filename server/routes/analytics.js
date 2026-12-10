/**
 * Analytics: what every agent run produced and cost, emails sent and
 * replies per day, AI spend per day and YouTube quota per day.
 */
const express = require('express');
const { handle } = require('./http');
const { parseJson } = require('../util');
const kolStats = require('../kol-stats');
const { runRow } = require('../agent');
const { roiFeedback } = require('../roi-analysis');
const snapshots = require('../roi-snapshots');
const { sourceSummary } = require('../reply-verification');
const { fail } = require('../util');

module.exports = function analyticsRoutes({ db, llm, quota }) {
  const r = express.Router();

  r.get('/', handle(async (req) => {
    const days = Math.max(7, Math.min(90, parseInt(req.query.days, 10) || 30));
    const runs = (await db.query('SELECT * FROM agent_runs ORDER BY created_at DESC LIMIT 100')).rows.map(runRow).map(kolStats.runSummary);
    const emails = (await db.query('SELECT sent_at, reply_at, reply_analysis FROM emails WHERE sent_at IS NOT NULL OR reply_at IS NOT NULL')).rows
      .map(e => ({ sent_at: e.sent_at, reply_at: e.reply_at, intent: parseJson(e.reply_analysis, null)?.intent || null }));
    const done = runs.filter(x => x.status !== 'running');
    const spend = await llm.dailySpend(days);
    const total = await db.queryOne('SELECT SUM(cost_usd) AS cost, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, COUNT(*) AS calls FROM llm_ledger');
    const byPurpose = (await db.query('SELECT purpose, SUM(cost_usd) AS cost_usd, COUNT(*) AS calls FROM llm_ledger GROUP BY purpose ORDER BY cost_usd DESC')).rows;
    return {
      days,
      totals: {
        runs: done.length,
        new_creators: done.reduce((a, x) => a + x.new_creators, 0),
        with_email: done.reduce((a, x) => a + x.with_email, 0),
        drafted: done.reduce((a, x) => a + x.drafted, 0),
        cost_usd: done.reduce((a, x) => a + x.cost_usd, 0),
        quota: done.reduce((a, x) => a + x.quota, 0),
      },
      runs,
      daily: kolStats.dailySeries(emails, { days }),
      reply_sources: await sourceSummary(db),
      quota: quota.history(days),
      quota_limit: quota.status().dailyLimit,
      llm: {
        daily: spend,
        by_purpose: byPurpose,
        total_cost_usd: total?.cost || 0,
        total_calls: total?.calls || 0,
      },
    };
  }));

  /**
   * The ROI feedback analysis. Computed now by default; ?snapshot=latest or
   * ?snapshot=<id> returns a frozen weekly snapshot as it was stored.
   */
  r.get('/roi-feedback', handle(async (req) => {
    const list = await snapshots.listSnapshots(db);
    if (req.query.snapshot) {
      const snap = await snapshots.getSnapshot(db, String(req.query.snapshot));
      if (!snap) throw fail('SNAPSHOT_NOT_FOUND', 'Snapshot not found', 404);
      return { source: 'snapshot', snapshot: { id: snap.id, created_at: snap.created_at, trigger: snap.trigger, data_hash: snap.data_hash }, snapshots: list, ...snap.data };
    }
    return { source: 'live', snapshots: list, ...(await roiFeedback(db)) };
  }));

  return r;
};
