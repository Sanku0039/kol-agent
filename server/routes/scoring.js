/**
 * Scoring proposals (the Scoring page under Results). Every decision here is
 * a person's: requests come from the logged-in operator, so they act as
 * 'human'; the agent can only write drafts (generate) and the code only
 * backtests. See scoring-proposals.js.
 */
const express = require('express');
const { handle } = require('./http');
const { fail } = require('../util');
const sp = require('../scoring-proposals');
const snapshots = require('../roi-snapshots');

module.exports = function scoringRoutes(deps) {
  const { db, tasks } = deps;
  const r = express.Router();
  const backtesting = new Set();

  /** Backtest in the background; the page polls the proposal. */
  const startBacktest = (id, opts = {}) => {
    if (backtesting.has(id)) throw fail('BACKTEST_RUNNING', 'A backtest of this proposal is running', 409);
    backtesting.add(id);
    tasks.run(`scoring backtest ${id}`, () => sp.runBacktest(deps, id, opts).finally(() => backtesting.delete(id)));
  };
  const idOf = (req) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) throw fail('BAD_ID', 'Bad proposal id');
    return id;
  };

  r.get('/', handle(async () => {
    const state = await sp.getState(db);
    const proposals = await sp.listProposals(db);
    // Channels scored in the running experiment, per arm.
    const arms = state.experiment
      ? (await db.query("SELECT arm, COUNT(DISTINCT channel_id) AS n FROM score_history WHERE experiment_id = ? AND status = 'done' GROUP BY arm", [state.experiment.id])).rows
      : [];
    const snap = await snapshots.getSnapshot(db, 'latest');
    return {
      state,
      arms: Object.fromEntries(arms.map(a => [a.arm, a.n])),
      proposals: proposals.map(p => ({ ...p, backtest_running: backtesting.has(p.id), backtest_complete: p.backtest ? sp.backtestComplete(p.backtest) : null })),
      v4_available: !proposals.some(p => p.version === sp.v4Proposal().version),
      // The calibration the proposals are judged against: the newest frozen weekly analysis, per tier.
      calibration: snap ? {
        id: snap.id, created_at: snap.created_at,
        tiers: Object.fromEntries(['P1', 'P2', 'P3'].map(t => [t, snap.data?.markets?.all?.tiers?.[t] || null])),
        markets: Object.fromEntries(['PK', 'IN', 'BD'].filter(m => snap.data?.markets?.[m]?.tiers)
          .map(m => [m, Object.fromEntries(['P1', 'P2', 'P3'].map(t => [t, snap.data.markets[m].tiers[t] || null]))])),
        versions: snap.data?.versions || [],
      } : null,
      limits: { control_share: sp.LIMITS.control_share, min_control_share: sp.LIMITS.min_control_share, max_control_share: sp.LIMITS.max_control_share },
    };
  }));

  r.get('/proposals/:id', handle(async (req) => {
    const p = await sp.getProposal(db, idOf(req));
    if (!p) throw fail('PROPOSAL_NOT_FOUND', 'Scoring proposal not found', 404);
    const base = await sp.promptOf(db, p.base_version);
    return { ...p, base_system_prompt: base.system || require('../llm-fit-review').SYSTEM, base_builder: base.builder, backtest_running: backtesting.has(p.id) };
  }));

  /** { kind: 'v4' } the agreed escaping proposal, or { kind: 'agent' } a draft from the calibration report. Backtested right after. */
  r.post('/proposals', handle(async (req) => {
    const kind = req.body?.kind;
    let p;
    if (kind === 'v4') p = await sp.createProposal(db, sp.v4Proposal(), { author: 'human' });
    else if (kind === 'agent') p = await sp.generateProposal(deps);
    else throw fail('BAD_KIND', 'kind must be v4 or agent');
    startBacktest(p.id);
    return { ...p, backtest_running: true };
  }));

  r.post('/proposals/:id/backtest', handle(async (req) => {
    const id = idOf(req);
    const p = await sp.getProposal(db, id);
    if (!p) throw fail('PROPOSAL_NOT_FOUND', 'Scoring proposal not found', 404);
    if (!['draft', 'backtested'].includes(p.status)) throw fail('BAD_TRANSITION', `A ${p.status} proposal is not backtested again`, 409);
    startBacktest(id);
    return { ok: true, backtest_running: true };
  }));

  r.post('/proposals/:id/approve', handle(async (req) => sp.approve(db, idOf(req), {
    actor: 'human', note: req.body?.note || null, control_share: req.body?.control_share,
  })));
  r.post('/proposals/:id/defer', handle(async (req) => sp.defer(db, idOf(req), { actor: 'human', note: req.body?.note || null })));
  r.post('/proposals/:id/resume', handle(async (req) => sp.resume(db, idOf(req), { actor: 'human', note: req.body?.note || null })));
  r.post('/proposals/:id/reject', handle(async (req) => sp.reject(db, idOf(req), { actor: 'human', note: req.body?.note || null })));
  r.post('/proposals/:id/rollback', handle(async (req) => sp.rollback(db, idOf(req), { actor: 'human', note: req.body?.note || null })));

  return r;
};
