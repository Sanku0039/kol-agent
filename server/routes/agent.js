const express = require('express');
const { handle } = require('./http');
const { fail } = require('../util');
const kolAgent = require('../kol-agent');
const agent = require('../agent');
const out = require('../outreach');
const { MARKETS } = require('../outreach-email');
const kw = require('../keyword-changes');
const adjacent = require('../adjacent');

module.exports = function agentRoutes(deps) {
  const { db, youtube, llm, quota } = deps;
  const r = express.Router();

  async function runWithOutcomes(row) {
    const run = agent.runRow(row);
    const trial = run?.steps.find(s => s.key === 'plan')?.detail?.adjacent;
    if (trial?.keyword && run.search_id) trial.outcome = await adjacent.outcome(db, run.id, trial.keyword);
    return run;
  }

  /** Header strip: each Gmail in use, the markets it sends for, today's count. */
  async function todayPerSender(outreach) {
    const senders = await out.marketSenders(deps, outreach);
    const usage = await out.sendsTodayBySender(db);
    const keys = new Map();
    for (const m of MARKETS) {
      const ms = senders.markets[m];
      if (!ms.key) continue;
      const row = keys.get(ms.key) || { key: ms.key, from: ms.from, configured: ms.configured, markets: [], paused: [] };
      (outreach.send_markets.includes(m) ? row.markets : row.paused).push(m);
      keys.set(ms.key, row);
    }
    return {
      senders: [...keys.values()].map(x => ({ ...x, ...(usage[x.key] || { sent: 0, queued: 0 }) })),
      no_sender: MARKETS.filter(m => !senders.markets[m].key),
      market_senders: senders.markets,
    };
  }

  r.get('/overview', handle(async () => {
    const settings = await agent.getAgentSettings(db);
    const outreach = await out.getOutreachSettings(db);
    const per = await todayPerSender(outreach);
    const sender = per.market_senders[settings.market] || { configured: false };
    const recent = await db.query('SELECT * FROM agent_runs ORDER BY created_at DESC LIMIT 10');
    const runs = await Promise.all(recent.rows.map(runWithOutcomes));
    return {
      settings,
      default_keywords: kolAgent.DEFAULT_KEYWORDS,
      estimate_quota: kolAgent.estimateQuota(kolAgent.runKeywords(settings)),
      quota: quota.status(),
      ready: { youtube: youtube.isConfigured(), llm: llm.isConfigured(), sender: !!sender.configured },
      sender: { configured: !!sender.configured, from: sender.from || null },
      today: {
        ...(await out.outreachToday(db)),
        daily_cap: outreach.daily_cap,
        auto_send: !!outreach.auto_send_by_market[settings.market],
        senders: per.senders,
        no_sender: per.no_sender,
      },
      running: runs.find(x => x.status === 'running') || null,
      runs,
      running_by_market: Object.fromEntries(runs.filter(run=>run.status==='running').map(run=>[run.market,run])),
      dispatch: require('../dispatch').report(db),
    };
  }));

  r.put('/settings', handle(async (req) => {
    const b = req.body || {};
    const patch = {};
    for (const k of ['market', 'keywords', 'markets', 'max_new', 'schedule_enabled', 'schedule_hour_utc', 'daily_quota_cap', 'run_quota_budget', 'keyword_agent_enabled', 'saturation_cooldown_days']) {
      if (b[k] !== undefined) patch[k] = b[k];
    }
    return agent.saveAgentSettings(db, patch);
  }));
  r.get('/dispatch',handle(()=>require('../dispatch').report(db)));
  r.put('/dispatch',handle(async req=>{
    await db.transaction(async tx=>require('../dispatch').configure(tx,req.body || {}));
    return require('../dispatch').report(db);
  }));

  r.post('/runs', handle(async (req) => {
    const { id } = await agent.startRun(deps, 'manual', req.body?.market || null, { tryAdjacent: req.body?.try_adjacent === true });
    return { id };
  }));

  // Every keyword added or retired, newest first; one can be undone.
  r.get('/keyword-changes', handle(async (req) => ({
    changes: await kw.listChanges(db, { market: MARKETS.includes(req.query.market) ? req.query.market : null }),
  })));
  r.post('/keyword-changes/:id/rollback', handle(async (req) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) throw fail('CHANGE_NOT_FOUND', 'Keyword change not found', 404);
    return agent.rollbackKeywordChange(db, id);
  }));

  r.get('/runs/:id', handle(async (req) => {
    const run = await runWithOutcomes(await db.queryOne('SELECT * FROM agent_runs WHERE id = ?', [req.params.id]));
    if (!run) throw fail('RUN_NOT_FOUND', 'Run not found', 404);
    return run;
  }));

  // "Stop after this step": the run checks before each step.
  r.post('/runs/:id/stop', handle(async (req) => agent.requestStop(db, req.params.id)));
  r.post('/runs/:id/resume',handle(async req=>{
    const {id}=await agent.resumeRun(deps,req.params.id);
    return {id};
  }));

  return r;
};
