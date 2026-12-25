// Deterministic business controls. No model calls, sender access or pricing decisions.
const { createHash } = require('crypto');
const { nowIso, parseJson, fail } = require('./util');
const { tierOf } = require('./priority');
const { notify } = require('./policy-notices');
const { money } = require('./trial-batches');
const rank = require('./ranking');
const weekly = require('./weekly-feedback');
const loss = require('./loss-budget');

const month = () => nowIso().slice(0, 7);
const ruleFor = (db, market, goal) => db.raw.prepare('SELECT * FROM cost_rules WHERE market=? AND goal=?').get(market, goal);
const holdsFor = (db, market, goal) => db.raw.prepare('SELECT * FROM cost_holds WHERE market=? AND goal=? AND resumed_at IS NULL').all(market, goal);

function configure(db, market, goal, body) {
  const n = body.min_creators;
  if (!Number.isInteger(n) || n < 2 || n > 10000) throw fail('SAMPLE_SIZE', 'Choose 2–10000 distinct creators');
  db.raw.prepare(`INSERT INTO cost_rules(market,goal,unit_limit,monthly_cap,min_creators,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(market,goal) DO UPDATE SET unit_limit=excluded.unit_limit, monthly_cap=excluded.monthly_cap,
      min_creators=excluded.min_creators, updated_at=excluded.updated_at`)
    .run(market, goal, money(body.unit_limit), money(body.monthly_cap), n, nowIso());
  notify(db, market, 'large', goal + ' 成本上限、预算或样本规则已更新');
}

function budget(db, market, goal) {
  const rule = ruleFor(db, market, goal);
  if (!rule) return null;
  let { reserved, spent } = db.raw.prepare(`SELECT
      COALESCE(SUM(CASE WHEN settled_at IS NULL THEN MAX(quote,COALESCE(accrued,0)) ELSE cost END),0) AS reserved,
      COALESCE(SUM(COALESCE(cost,accrued,0)),0) AS spent
    FROM placements WHERE market=? AND goal=? AND substr(signed_at,1,7)=?`).get(market, goal, month());
  const {unassigned}=db.raw.prepare("SELECT COALESCE(SUM(suspense),0) unassigned FROM cash_payments WHERE market=? AND goal=? AND substr(paid,1,7)=?").get(market,goal,month());
  reserved+=unassigned;
  spent+=unassigned;
  return { ...rule, month: month(), unassigned,reserved, spent, remaining: Math.max(0, rule.monthly_cap - reserved) };
}

function reserve(db, market, goal, quote) {
  const b = budget(db, market, goal);
  if (b && quote > b.remaining) throw fail('OVER_BUDGET', 'The monthly commitment cap would be exceeded');
}

function resume(db, market, goal, id, reason) {
  const b = budget(db, market, goal);
  if (!reason || !Number.isSafeInteger(id) || (b && b.reserved > b.monthly_cap)) {
    throw fail('REVIEW', 'Resolve any budget overrun and record a restart reason');
  }
  const incident = db.raw.prepare('SELECT scope FROM cost_holds WHERE id=? AND market=? AND goal=?').get(id,market,goal);
  if (incident?.scope === 'loss' && !loss.report(db,market,goal)?.available)
    throw fail('REVIEW','Resolve the loss overrun before resuming');
  const r = db.raw.prepare(`UPDATE cost_holds SET resumed_at=?, reason=?
    WHERE id=? AND market=? AND goal=? AND resumed_at IS NULL`).run(nowIso(), reason, id, market, goal);
  if (!r.changes) throw fail('STALE', 'Refresh the alert', 409);
  notify(db, market, 'medium', goal + ' 已人工复核，恢复受影响的合作候选组');
}

// Snapshot both the first observed tier and the exact experiment in force.
// A later re-score must never rewrite the lineage of an existing placement.
function lineage(db, id, tier) {
  const prior = db.raw.prepare(`SELECT score FROM score_history WHERE channel_id=? AND status='done'
    AND score IS NOT NULL ORDER BY id DESC`).all(id).map(r => tierOf(r.score));
  const last = db.raw.prepare(`SELECT prompt_version,arm,experiment_id FROM score_history WHERE channel_id=?
    AND status='done' ORDER BY id DESC LIMIT 1`).get(id);
  return { initial: prior.at(-1) || tier, origin: prior.find(t => t !== tier) || tier, prompt: last?.prompt_version,
    prompt_arm: last?.arm, prompt_experiment: last?.experiment_id };
}

const scopeOf = (origin, tier) => origin && origin > tier ? origin + '>' + tier : tier;

function gateFor(db, market) {
  const goal = parseJson(db.raw.prepare('SELECT value FROM settings WHERE key=?').get('goal_' + market)?.value, 'growth');
  const holds = new Set(holdsFor(db, market, goal).map(r => r.scope));
  const promoted = require('./creator-advancement').existing(db, market, goal);
  const b = budget(db, market, goal);
  const lossBudget = loss.report(db,market,goal);
  const unsettled=new Set(db.raw.prepare('SELECT channel_id FROM placements WHERE market=? AND recon_hold=1').all(market).map(r=>r.channel_id));
  const paused = new Set();
  const finalOver = new Set();
  const flagged = new Set();
  const seen = new Set();
  const affected = new Set();
  for (const p of db.raw.prepare(`SELECT channel_id,tier,snapshot,feedback,promotion,settled_at,due_at,cost,users,attribution_fault FROM placements
      WHERE market=? AND goal=? ORDER BY signed_at DESC`).all(market, goal)) {
    const feedback = parseJson(p.feedback);
    if (!p.attribution_fault && !seen.has(p.channel_id)) {
      const matureOver = goal === 'growth' && b && p.settled_at >= p.due_at && p.settled_at <= nowIso() &&
        p.users != null && p.cost > p.users * b.unit_limit;
      if (feedback?.paused) paused.add(p.channel_id);
      if (matureOver && !(parseJson(p.snapshot)?.trial && feedback?.final && feedback.limit && !feedback.paused)) finalOver.add(p.channel_id);
      seen.add(p.channel_id);
    }
    if (!p.settled_at && parseJson(p.promotion)?.alert && require('./promotion').waiting(p)) flagged.add(p.channel_id);
    if (holds.has(scopeOf(parseJson(p.snapshot)?.origin, p.tier))) affected.add(p.channel_id);
  }
  return (id, tier) => {
    if (unsettled.has(id)) return 'reconciliation';
    if (flagged.has(id)) return 'promotion_warning';
    if (paused.has(id)) return 'creator_cost';
    if (holds.has('loss') || lossBudget?.available === 0) return 'loss_cap';
    if (b?.remaining === 0) return 'monthly_cap';
    if (!holds.size) return finalOver.has(id) ? 'creator_cost' : null;
    if (promoted.has(id) && ['P3', 'P1', 'P3>P1'].some(scope => holds.has(scope))) return 'cost_hold';
    if (holds.has('all') || holds.has('budget') || affected.has(id) || holds.has(tier) ||
        holds.has(scopeOf(lineage(db, id, tier).origin, tier))) return 'cost_hold';
    return finalOver.has(id) ? 'creator_cost' : null;
  };
}

function summarize(rows, rule) {
  const cost = rows.reduce((s, p) => s + p.cost, 0);
  const results = rows.reduce((s, p) => s + (rule.goal === 'growth' ? p.users : p.views), 0);
  const unit = rule.goal === 'growth' ? 1 : 1000;
  const n = new Set(rows.map(p => p.channel_id)).size;
  return { cost, results, n, unit_cost: results ? Math.round(cost * unit / results) : null,
    over: n >= rule.min_creators && cost * unit > results * rule.unit_limit };
}

function hold(db, rule, scope, evidence) {
  const { market, goal } = rule;
  const json = JSON.stringify(evidence);
  // The same creators can be visible in both the promoted cohort and an
  // experiment. A reviewed measurement must not reopen through the other view.
  const { cost, results, n, weeks, last, limit } = evidence;
  const measurement = scope === 'budget' ? evidence : { cost, results, n, weeks, last, limit };
  const signature = createHash('sha256').update(JSON.stringify([market, goal, scope, measurement])).digest('hex');
  const r = db.raw.prepare(`INSERT INTO cost_holds(market,goal,scope,evidence,signature,at)
    VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(market, goal, scope, json, signature, nowIso());
  if (r.changes) notify(db, market, 'critical', goal + ' · ' + scope +
    ' 成本超线，已暂停相关新增合作。请核查决策页并记录恢复原因。', 'hold-' + r.lastInsertRowid);
  return !!r.changes;
}

function groups(rows, key) {
  const out = new Map();
  for (const p of rows) {
    const k = key(p);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(p);
  }
  return out;
}

function cohorts(placements, rule) {
  const start = new Date(Date.now() - 90 * 86400000).toISOString();
  const rows = placements.filter(p => p.goal === rule.goal && p.settled_at >= start && p.settled_at <= nowIso() &&
      p.cost > 0 && (rule.goal === 'growth' ? p.users : p.views) != null)
    .map(p => ({ ...p, s: parseJson(p.snapshot, {}), weeks: Math.round((Date.parse(p.due_at) - Date.parse(p.signed_at)) / 604800000) }));
  return groups(rows, p => p.weeks);
}

function assess(db, rule, scope, rows, detail = {}) {
  const summary = summarize(rows, rule);
  if (summary.over) hold(db, rule, scope, { ...summary, ...detail, weeks: rows[0].weeks,
    last: rows.map(p => p.settled_at).sort().at(-1), limit: rule.unit_limit });
  return summary;
}

// A bad cohort can be fenced without evidence that a release caused it.
// Revert only the active experiment with a sufficiently large, healthy
// concurrent control and a material (>20%) efficiency loss.
async function compare(db, rule, rows, kind, weights) {
  const key = kind + '_experiment';
  const arm = kind + '_arm';
  const concurrent = rows.filter(p => !p.recon_hold && !p.attribution_fault && p.s[key] && ['treatment', 'control'].includes(p.s[arm]));
  for (const group of groups(concurrent, p => JSON.stringify([p.s[key], p.s.origin || p.tier,
    kind === 'rank' ? p.tier : p.s.rank_experiment || 0])).values()) {
    const test = group.filter(p => p.s[arm] === 'treatment');
    const base = group.filter(p => p.s[arm] === 'control');
    const control = summarize(base, rule);
    for (const candidates of groups(test, p => p.tier).values()) {
      const p = candidates[0], id = p.s[key];
      const scope = scopeOf(p.s.origin, p.tier);
      const current = assess(db, rule, scope, candidates, { kind, version: id, control });
      if (!current.over || control.n < rule.min_creators || control.over || !control.results ||
          current.results * control.cost >= 0.8 * control.results * current.cost ||
          !holdsFor(db, rule.market, rule.goal).some(h => h.scope === scope)) continue;
      if (kind === 'prompt') {
        await require('./scoring-proposals').rollbackExperiment(db, id);
      } else if (weights.find(w => w.tier === p.tier)?.version === id) {
        rank.changeWeights(db, rule.market, rule.goal, { action: 'rollback', tier: p.tier, version: id }, rows);
        weights.find(w => w.tier === p.tier).version = null;
      }
    }
  }
}

async function monitor(db, rule, placements) {
  const { market, goal } = rule;
  const b = budget(db, market, goal);
  if (b.reserved > b.monthly_cap) hold(db, rule, 'budget', { month: b.month, reserved: b.reserved, limit: b.monthly_cap });
  const weights = rank.rankings(db, market, goal, placements);
  for (const rows of cohorts(placements.filter(p=>!p.recon_hold), rule).values()) {
    assess(db, rule, 'all', rows);
    for (const [scope, group] of groups(rows, p => scopeOf(p.s.origin, p.tier))) {
      if (scope.includes('>')) assess(db, rule, scope, group);
    }
    await compare(db, rule, rows, 'rank', weights);
    await compare(db, rule, rows, 'prompt', weights);
  }
  const {mature_weeks} = await require('./roi-analysis').analysisParams(db);
  require('./track-strategy').learn(db,rule,placements,mature_weeks);
  if (holdsFor(db, market, goal).length || !b.remaining) return;
  if (require('./trial-batches').latest(db, market)?.status !== 'paused') {
    require('./creator-advancement').advance(db, rule, placements);
  }
  await require('./failure-learning').enroll(db,rule,placements,mature_weeks);
  for (const w of weights) {
    const floor = goal === 'growth' ? 10000 : 10000000;
    if (w.sources.proposal && w.sources.after.per100 * rule.unit_limit >= floor) {
      rank.changeWeights(db, market, goal, { action: 'adopt_mix', tier: w.tier, version: w.version }, placements, true);
    } else if (w.proposal && w.after * rule.unit_limit >= floor) {
      rank.changeWeights(db, market, goal, { action: 'approve_weights', ...w, weights: w.proposal }, placements, true);
    }
  }
}

async function cycle(db, market) {
  return db.transaction(async tx => {
    const rows = tx.raw.prepare('SELECT * FROM placements WHERE market=?').all(market);
    const rules = tx.raw.prepare('SELECT * FROM cost_rules WHERE market=?').all(market);
    weekly.refresh(tx, market, rows, rules.find(r => r.goal === 'growth')?.unit_limit);
    require('./user-quality').refresh(tx,market);
    for (const {goal} of tx.raw.prepare('SELECT goal FROM loss_rules WHERE market=?').all(market))
      loss.refresh(tx,market,goal,rows);
    for (const rule of rules) await monitor(tx, rule, rows);
  });
}

function report(db, market, goal) {
  const rule = budget(db, market, goal);
  const rows = rule ? db.raw.prepare('SELECT * FROM placements WHERE market=? AND goal=?').all(market, goal) : [];
  const results = [];
  if (rule) for (const [weeks, group] of cohorts(rows, rule)) {
    results.push({ weeks, scope: 'all', ...summarize(group, rule) });
    for (const [scope, peers] of groups(group, p => scopeOf(p.s.origin, p.tier))) {
      results.push({ weeks, scope, ...summarize(peers, rule) });
    }
  }
  const notices = db.raw.prepare(`SELECT id,level,message,at,sent_at,error,attempts FROM policy_notices
    WHERE market=? OR market IS NULL ORDER BY rowid DESC LIMIT 20`).all(market);
  return { rule, loss:loss.report(db,market,goal), results, notices, holds: holdsFor(db, market, goal).map(h => ({ ...h, evidence: parseJson(h.evidence) })) };
}

// Also pick up weekly rows written by an external import process.
function start({ db, youtube }) {
  const tick = async () => {
    if (!db.raw.open) return;
    try {
      for (const { market } of db.raw.prepare('SELECT DISTINCT market FROM placements WHERE settled_at IS NULL AND deal_id IS NOT NULL').all()) {
        await cycle(db, market);
      }
    } catch {
      console.error('Weekly feedback refresh failed');
    }
  };
  const timer = setInterval(tick, 300000);
  timer.unref();
  const videoTimer = setInterval(() => require('./promotion').refresh(db, youtube)
    .catch(() => console.error('Promotion statistics refresh failed')), 3600000);
  videoTimer.unref();
  return () => { clearInterval(timer); clearInterval(videoTimer); };
}

module.exports = { budget, holdsFor, start, configure, resume, gateFor, reserve, lineage, cycle, report, summarize };
