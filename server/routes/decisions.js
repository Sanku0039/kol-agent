const express = require('express');
const { randomInt } = require('crypto');
const { handle } = require('./http');
const { fail, nowIso, newId, parseJson } = require('../util');
const { listCandidates } = require('../channels');
const { marketOf } = require('../outreach-email');
const { videoQuality } = require('../video-quality');
const { fetchChannelEvidence } = require('../youtube-discovery');
const { eligibility } = require('../eligibility');
const { setSetting } = require('../settings');
const { context } = require('../decision-context');
const { currentRates } = require('../fx');
const rank = require('../ranking');
const advancement = require('../creator-advancement');
const growth = require('../channel-growth');
const policy = require('../cost-policy');
const weekly = require('../weekly-feedback');
const notices = require('../policy-notices');
const budgets = require('../trial-batches');
const tracks = require('../track-strategy');
const loss = require('../loss-budget');
const blind = require('../blind');

function check(ok, code, message) {
  if (!ok) throw fail(code, message);
}
const noteOf = body => typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12;

// Imported benchmarks use the ROI page's current-rate convention. Only
// counted, non-estimated, mature records with a tier at signing are peers.
async function benchmarks(db, market, weeks) {
  const rates = await currentRates(db);
  const until = new Date(Date.now() - weeks * 7 * 86400000).toISOString().slice(0, 10);
  return db.raw.prepare(`SELECT id,channel_id,users,currency,deal_date,tier_at_signing AS tier,
      COALESCE(prepay_pkr,0)+COALESCE(paid_pkr,0) AS local_cost FROM deals d
    WHERE market=? AND date(deal_date) IS NOT NULL AND deal_date<=? AND excluded=0 AND estimated=0 AND users>=0
      AND EXISTS(SELECT 1 FROM deal_weeks w WHERE w.deal_id=d.id AND w.counted=1 AND w.estimated=0
        AND (d.users>0 OR w.users_cumulative IS NOT NULL))
      AND NOT EXISTS(SELECT 1 FROM placements p WHERE p.deal_id=d.id)`).all(market, until)
    .map(d => ({ ...d, cost: Math.round(100 * d.local_cost / rates[d.currency]) }))
    .filter(d => d.cost > 0 && Number.isSafeInteger(d.cost));
}

function matchingDeals(history, p) {
  return history.filter(d => d.channel_id === p.channel_id && d.deal_date >= p.signed_at.slice(0, 10));
}

async function dashboard(db, market, config) {
  const ctx = await context(db, market);
  const imported = await benchmarks(db, market, ctx.weeks);
  const history = imported.concat(ctx.placements.filter(p => !p.recon_hold && !p.attribution_fault && p.settled_at && p.users != null));
  const active = new Set(ctx.placements.filter(p => !p.settled_at).map(p => p.channel_id));
  const visible = ctx.creators.filter(c => (c.tier || c.reserve) && c.block !== 'incomplete' && c.block !== 'p3' && !active.has(c.id));
  const creators = visible.map(c => c.block === 'sample'
    ? { id: c.id, name: c.name, youtube_id: c.youtube_id, titles: c.titles, videos: c.videos, block: c.block, fingerprint: c.fingerprint }
    : { ...c, guidance: rank.guidance(history, c.id, c.tier) });
  const watch = growth.report(db, market, nowIso());
  const trends = new Map(watch.map(r => [r.id, r]));
  const first = c => c.tier === 'P1' && !c.block;
  const prioritize = creators.some(c => c.advancement && !c.block);
  creators.sort((a, b) => (prioritize && Number(first(b)) - Number(first(a))) ||
    (b.score ?? -1)*(b.quality?.factor || 1) - (a.score ?? -1)*(a.quality?.factor || 1)
    || (b.fit ?? -1) - (a.fit ?? -1)
    || growth.comparePotential(!a.block && trends.get(a.id), !b.block && trends.get(b.id)));
  const choices = weekly.available(db, market);
  const payees=new Map(db.raw.prepare('SELECT placement_id,payee FROM payment_payees').all().map(r=>[r.placement_id,r.payee]));
  const placements = ctx.placements.map(({ snapshot, ...p }) => {
    const feedback = parseJson(p.feedback);
    const last = feedback?.periods.at(-1);
    const linked = p.deal_id && !feedback?.stale && last?.users != null && last.cost > 0
      ? [{ id: p.deal_id, deal_date: last.date, users: last.users, cost: p.accrued ?? last.cost }] : [];
    return { ...p, payee:payees.get(p.id), outcome_state:require('../failure-learning').outcomeState(p), quality_latest:ctx.user_quality.observations.find(row=>row.placement_id===p.id),
      feedback, signed_growth: parseJson(snapshot)?.growth, contact_source: parseJson(snapshot)?.contact_source || 'unknown', promotion: parseJson(p.promotion), origin: parseJson(snapshot)?.origin,
      choices: p.settled_at || p.deal_id ? [] : choices.filter(d => weekly.matches(d, p)),
      imports: p.settled_at ? [] : p.deal_id ? linked :
        matchingDeals(imported, p).map(({ id, deal_date, cost, users }) => ({ id, deal_date, cost, users })) };
  });
  const funnel = db.raw.prepare(`WITH sampled AS (
      SELECT channel_id, MIN(at) AS sampled_at FROM creator_review_events
      WHERE decision='sample' AND market=? GROUP BY channel_id
    ) SELECT COUNT(*) AS sampled,
      COUNT(CASE WHEN EXISTS(SELECT 1 FROM creator_review_events r WHERE r.channel_id=s.channel_id
        AND r.at >= s.sampled_at AND r.decision='approve') THEN 1 END) AS approved,
      COUNT(e.sent_at) AS contacted, COUNT(e.reply_at) AS replied,
      COUNT(CASE WHEN EXISTS(SELECT 1 FROM placements p WHERE p.channel_id=s.channel_id
        AND p.signed_at>=s.sampled_at AND p.tier='P3') THEN 1 END) AS committed,
      COUNT(CASE WHEN EXISTS(SELECT 1 FROM placements p WHERE p.channel_id=s.channel_id
        AND p.signed_at>=s.sampled_at AND p.tier='P3' AND p.settled_at IS NOT NULL) THEN 1 END) AS settled
    FROM sampled s LEFT JOIN emails e ON e.channel_id=s.channel_id AND e.sent_at>=s.sampled_at`).get(market);
  return { ...ctx, creators, placements, funnel, payments:require('../payment-reconciliation').report(db,market,ctx.goal), failure_learning:require('../failure-learning').report(db,ctx),
    strategy: ctx.strategy ? tracks.summary(db,ctx.strategy) : tracks.disabled(db,market,ctx.goal,ctx.weeks),
    p3_learning: advancement.patterns(db, market, ctx.goal, ctx.weeks),
    growth: watch,
    policy: { ...policy.report(db, market, ctx.goal), lark: notices.configured(config) },
    pool: ctx.creators.filter(canSample).length,
    incomplete: ctx.creators.filter(c => c.block === 'incomplete').length };
}

const canSample = c => c.block === 'p3' && c.reachable && !c.contact;

function review(db, c, decision, note) {
  const at = nowIso();
  db.raw.prepare(`INSERT INTO creator_review_events(channel_id,market,decision,fingerprint,note,at)
    VALUES(?,?,?,?,?,?)`).run(c.id, c.market, decision, c.fingerprint, note, at);
  db.raw.prepare(`INSERT INTO creator_reviews(channel_id,decision,fingerprint,note,at) VALUES(?,?,?,?,?)
    ON CONFLICT(channel_id) DO UPDATE SET decision=excluded.decision, fingerprint=excluded.fingerprint,
      note=excluded.note, at=excluded.at`).run(c.id, decision, c.fingerprint, note, at);
  if (decision === 'reject') db.raw.prepare(`UPDATE negotiation_rounds SET state='excluded',reason=?,finished_at=?
    WHERE finished_at IS NULL AND case_id IN (SELECT id FROM blind_cases WHERE channel_id=?)`).run(note,at,c.id);
  if (decision === 'reject') db.raw.prepare(`UPDATE emails SET status='draft', scheduled_at=NULL,
    sender_key=NULL WHERE channel_id=? AND status='scheduled'`).run(c.id);
}

function commit(db, ctx, c, body) {
  check(!require('../business-contacts').needsConfirmation(db,c.id),
    'REPRESENTATION','Confirm which channels the shared business contact represents in Outreach first');
  const { market, goal, weeks, batch, placements } = ctx;
  check(c.tier && !c.block && body.version === c.version && body.confirmed === true, 'HELD', 'Confirm the current recommendation first');
  check((body.advanced_at ?? null) === (c.advancement?.at ?? null), 'STALE', 'Refresh the performance tier');
  check(!placements.some(p => p.channel_id === c.id && !p.settled_at), 'DUPLICATE', 'Already committed');
  const agreement = blind.agreement(db,ctx,c,body);
  const {quote,f,fits} = loss.estimate(db,ctx,c,body);
  check(c.quality?.cap==null || quote<=c.quality.cap,'QUALITY_CAP','Reduce the repeat placement to its user-quality limit');
  check(!f || fits,'LOSS_CAP','Reduce the commitment to fit the remaining ordinary loss budget');
  policy.reserve(db, market, goal, quote);
  const trial = c.tier === 'P3' || !!agreement || c.strategy?.arm === 'failure';
  if (trial) budgets.checkCapacity(batch, goal, {...body,quote});
  if (c.reserve) check(trial && c.reserve.phase === 'trial' && quote <= c.reserve.remaining,
    'RESERVE_CAP', 'Returning creators are limited to 10% of the P3 batch per creator');
  if (c.strategy) {
    check(!c.strategy.pilot || (trial && weeks === c.strategy.weeks), 'TRIAL', 'Pilot requires the trial batch and original observation period');
    check(quote <= c.strategy.remaining,'TRACK_CAP','Track or pilot budget exceeded');
  }
  const signed = nowIso();
  const due = new Date(Date.parse(signed) + weeks * 7 * 86400000).toISOString();
  const keyword = db.raw.prepare('SELECT found_keyword FROM channels WHERE id=?').get(c.id).found_keyword;
  const source = agreement ? 'manual' : body.contact_source ?? 'unknown';
  check(['agent', 'manual', 'unknown'].includes(source), 'SOURCE', 'Choose a contact source');
  const snapshot = JSON.stringify({ keyword, user_quality:c.quality, negotiation:agreement, forecast:f?.data, strategy:c.strategy || undefined, contact_source: source, features: c.features, score: c.score, fit: c.fit, videos: c.videos,
    growth: growth.asOf(db, c.id, signed), titles: c.titles,
    reserve: c.reserve ? { checked_at: c.reserve.checked_at, cap: Math.floor(batch.cap / 10) } : undefined,
    weeks, subscribers: c.subscribers, rule_score: c.rule_score, llm_score: c.llm_score, rule_weight: c.rule_weight,
    ...policy.lineage(db, c.id, c.tier),
    ...(c.advancement ? { origin: 'P3', advancement: c.advancement.at }
      : { rank_arm: c.rank_arm, rank_experiment: c.rank_experiment }),
    version: c.version, weights: c.weights, trial: c.trial, approval: c.decision, fingerprint: c.fingerprint });
  const placement = newId();
  db.raw.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,batch_id,quote,snapshot,signed_at,due_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(placement, c.id, market, c.tier, goal, trial ? batch.id : null, quote, snapshot, signed, due);
  if (f) loss.insert(db,placement,f);
  if (c.strategy?.pilot) {
    const saved = db.raw.prepare(`UPDATE track_trials SET placement_id=? WHERE market=? AND goal=? AND channel_id=?
      AND cohort=? AND selected=1 AND placement_id IS NULL`).run(placement,market,goal,c.id,c.strategy.pilot);
    check(saved.changes === 1, 'STALE','Pilot changed');
  }
}

// A cohort has one track. Use the same transactional gates as a single
// placement, shrinking all shared balances as each offer is accepted.
function allocate(db,ctx,body) {
  const {offers}=body;
  check(ctx.goal==='growth' && body.confirmed===true && loss.read(db,ctx.market,ctx.goal) &&
    Array.isArray(offers) && offers.length && offers.length<=60 &&
    new Set(offers.map(o=>o?.id)).size===offers.length,'BATCH','Choose distinct negotiated offers');
  const batch=ctx.batch;
  check(batch?.id && body.batch_id===batch.id && batch.status==='open' && batch.goal===ctx.goal,
    'NO_BATCH','Open the matching trial batch');
  const cases=blind.report(db,ctx.market,ctx.goal).cases.filter(r=>r.cohort===body.cohort &&
    r.state==='agreed' && !r.placement_id);
  const entries=offers.map(o=>{
    const r=cases.find(r=>r.channel_id===o?.id);
    const c=ctx.creators.find(x=>x.id===o?.id);
    check(r && r.agreed===o.quote && c?.strategy?.pilot===body.cohort && !c.block &&
      c.fingerprint===o.fingerprint && c.version===o.version,'STALE','Refresh the agreed offers');
    const {quote,f}=loss.estimate(db,ctx,c,o);
    return {c,o,quote,reserved:f.reserved};
  });
  // Prefer volume, then lower loss. Ties preserve the shuffled contact order.
  entries.sort((a,b)=>b.o.expected_users-a.o.expected_users || a.reserved-b.reserved);
  let room=loss.report(db,ctx.market,ctx.goal).available;
  let spend=ctx.strategy.totals[entries[0].c.strategy.bucket].left;
  let accepted=0;
  for (const {c,o,quote,reserved} of entries) {
    if (!o.expected_users || !room || reserved>room ||
      quote>Math.min(spend,batch.remaining,c.strategy.remaining,c.quality?.cap ?? Infinity)) continue;
    commit(db,ctx,c,{...o,batch_id:batch.id,confirmed:true});
    room-=reserved;
    spend-=quote;
    batch.remaining-=quote;
    accepted++;
  }
  check(accepted,'NO_FIT','No positive-growth offer fits the remaining budgets');
}

async function settle(db, ctx, body) {
  const p = ctx.placements.find(x => x.id === body.id);
  check(p && !p.settled_at && p.due_at <= nowIso() && body.confirmed === true, 'NOT_MATURE', 'Confirm final results after the observation period');
  check(!p.recon_hold,'RECON_HOLD','Resolve the payment discrepancy before confirming settlement');
  let { users, cost } = body;
  let settledWeek=null;
  if (p.deal_id && body.deal_id) {
    const f = parseJson(p.feedback);
    const last = f?.periods.at(-1);
    check(p.deal_id === body.deal_id && !f?.stale && last?.users != null, 'BAD_DEAL', 'Verify the linked weekly results');
    users=last.users;
    cost=p.accrued;
    settledWeek=last.date;
  } else if (body.deal_id) {
    const hit = matchingDeals(await benchmarks(db, ctx.market, ctx.weeks), p).find(d => d.id === body.deal_id);
    check(hit, 'BAD_DEAL', 'Choose an unused settled deal for this creator');
    ({ users, cost } = hit);
  }
  const {paid}=db.raw.prepare("SELECT COALESCE(SUM(cents),0) paid FROM cash_payments WHERE related=? AND state<>'pending'").get(p.id);
  check(!(cost<paid),'RECON_COST','The final cost must include all confirmed debits');
  const views = body.views ?? null;
  check((count(users) || (p.goal === 'reach' && users == null)) && (count(views) || (p.goal === 'growth' && views == null)),
    'RESULT', 'Enter a final outcome, including zero');
  const fault = body.attribution_fault;
  check(fault == null || (p.goal === 'growth' && typeof fault === 'string' && fault.trim() && fault.length <= 500),
    'ATTRIBUTION','Record the verified attribution fault');
  const contribution = body.contribution ?? null;
  check(contribution == null || (Number.isSafeInteger(contribution) && Math.abs(contribution) <= 1e12),
    'CONTRIBUTION', 'Enter the attributed value before the creator fee in CNY cents or leave it blank');
  // Do not discard a cost overrun. It must count towards the stop condition.
  db.raw.prepare(`UPDATE placements SET cost=?, users=?, views=?, settled_at=?, deal_id=?, contribution=?, attribution_fault=?,settled_week=? WHERE id=?`)
    .run(budgets.money(cost), users ?? null, views, nowIso(), p.deal_id || body.deal_id || null, contribution, fault?.trim() || null, settledWeek,p.id);
  if (p.batch_id) db.raw.prepare('UPDATE trial_batches SET sealed_at=COALESCE(sealed_at,?) WHERE id=?').run(nowIso(), p.batch_id);
}

async function apply(db, market, body) {
  const ctx = await context(db, market);
  const { action } = body;
  const paymentAction=['payment_import','payment_payee','payment_resolve'].includes(action);
  check(paymentAction ? ['growth','reach'].includes(body.goal) : body.goal === ctx.goal, 'STALE', 'Refresh the market goal');
  const note = noteOf(body);
  switch (action) {
    case 'payment_import':
      require('../payment-reconciliation').ingest(db,market,body.goal,body.items);
      break;
    case 'payment_payee':
      require('../payment-reconciliation').setPayee(db,market,body.goal,body.id,body.payee);
      break;
    case 'payment_resolve':
      require('../payment-reconciliation').resolve(db,market,body.goal,body);
      break;
    case 'tracks':
      tracks.configure(db,market,ctx.goal,body);
      break;
    case 'track_sample':
      if (body.design==='blind') blind.create(db,ctx,body);
      else require('../track-trials').draw(db,ctx,body.track,body.design,body.size);
      break;
    case 'allocate_blind':
      return allocate(db,ctx,body);
    case 'loss_limits':
      loss.configure(db,market,ctx.goal,body);
      break;
    case 'quality_rules':
      require('../user-quality').configure(db,market,body);
      break;
    case 'second_round':
      blind.second(db,ctx,body.cohort);
      break;
    case 'limits':
      policy.configure(db, market, ctx.goal, body);
      break;
    case 'resume_cost':
      policy.resume(db, market, ctx.goal, body.id, note);
      break;
    case 'link_deal':
      weekly.link(db, ctx, body);
      break;
    case 'goal':
      check(rank.GOALS.includes(body.next), 'GOAL', 'Choose growth or reach');
      await setSetting(db, 'goal_' + market, body.next);
      if (ctx.goal !== body.next) notices.notify(db, market, 'large', '投放目标调整为 ' + body.next);
      break;
    case 'sample': {
      const pool = ctx.creators.filter(canSample);
      check(Number.isInteger(body.size) && body.size > 0 && body.size <= Math.min(20, pool.length), 'SIZE', 'Invalid sample size');
      for (let i = 0; i < body.size; i++) review(db, pool.splice(randomInt(pool.length), 1)[0], 'sample', '');
      break;
    }
    case 'open':
      budgets.openBatch(db, market, ctx.goal, { ...body, note });
      break;
    case 'seal':
      check(ctx.batch?.status === 'open' && ctx.batch.id === body.id, 'BATCH', 'No matching open batch');
      db.raw.prepare('UPDATE trial_batches SET sealed_at=? WHERE id=?').run(nowIso(), body.id);
      break;
    case 'attribution_fault': {
      const result = db.raw.prepare(`UPDATE placements SET attribution_fault=? WHERE id=? AND market=?
        AND goal='growth' AND settled_at IS NOT NULL AND attribution_fault IS NULL`).run(note,body.id,market);
      check(note && result.changes,'ATTRIBUTION','Choose a settled growth placement and record the verified fault');
      break;
    }
    case 'settle':
      await settle(db, ctx, body);
      break;
    case 'approve_weights':
    case 'rollback':
      rank.changeWeights(db, market, ctx.goal, body, ctx.placements);
      break;
    case 'review':
    case 'commit': {
      const c = ctx.creators.find(x => x.id === body.id);
      check(c && body.fingerprint === c.fingerprint, 'STALE', 'Evidence changed. Review again');
      if (action === 'commit') return commit(db, ctx, c, body);
      check(note && ['reject', 'approve'].includes(body.decision), 'REVIEW', 'Choose a decision and record why');
      if (body.decision === 'approve') {
        check(['brand_safety','sample','adjacent_review','advanced_review','anomaly'].includes(c.block), 'HELD', 'Approval unavailable');
        const reviewed = c.gambling && !c.otherRisk && body.gambling_reviewed === true;
        check(!c.risk || c.block === 'sample' || reviewed || body.false_positive === true,
          'RISK', 'Review the gambling signal and resolve any other brand risks');
      }
      const clear = c.tier === 'P3' && c.block === 'brand_safety' && body.decision === 'approve';
      const accepted = body.decision==='approve' && c.gambling && !c.otherRisk && body.gambling_reviewed===true;
      review(db, c, clear ? 'clear' : body.decision, accepted ? '[gambling reviewed] '+note : note);
      break;
    }
    default: throw fail('ACTION', 'Unknown decision');
  }
}

module.exports = function decisionRoutes(deps) {
  const { db, config } = deps;
  const r = express.Router();
  r.get('/:market/placements/:id/weekly-history',handle(req=>{
    const p=db.raw.prepare('SELECT deal_id FROM placements WHERE market=? AND id=?').get(req.params.market,req.params.id);
    check(p,'PLACEMENT','Choose a placement in this market');
    return db.raw.prepare('SELECT before_json,after_json,at FROM weekly_revisions WHERE deal_id=? ORDER BY id DESC')
      .all(p.deal_id).map(v=>({at:v.at,before:parseJson(v.before_json),after:parseJson(v.after_json)}));
  }));
  r.post('/:market/profile', handle(req => require('../track-profile').preview(deps,req.params.market,req.body || {})));
  r.get('/:market', handle(async req => {
    const data = await dashboard(db, req.params.market, config);
    data.blind = {enabled:!!deps.auth.negotiatorEnabled,...blind.report(db,data.market,data.goal)};
    return data;
  }));
  r.post('/:market/quality',handle(async req=>{
    const market=marketOf(req.params.market);
    check(market,'MARKET','Choose a supported market');
    return db.transaction(async tx=>{
      const result=require('../user-quality').importSamples(tx,market,req.body?.items);
      await policy.cycle(tx,market);
      return result;
    });
  }));
  r.post('/:market/estimate',handle(async req => {
    const ctx=await context(db,req.params.market);
    const c=ctx.creators.find(c=>c.id===req.body?.id);
    check(c && !c.block && ctx.goal===req.body.goal,'HELD','Refresh the current candidate');
    const {quote,available,fits,f}=loss.estimate(db,ctx,c,req.body);
    check(f,'LOSS_RULE','Set a loss ceiling first');
    return {quote,available,fits,reserved:f.reserved,base:f.base,n:f.data.n};
  }));
  // Explicit refresh for pre-migration creators. No score, draft or send.
  r.post('/:market/refresh', handle(async req => {
    const { youtube } = deps;
    const market = marketOf(req.params.market);
    check(market && typeof req.body?.id === 'string', 'MARKET', 'Choose a channel and market');
    const [c] = await listCandidates(db, 'country=? AND id=?', [market, req.body.id]);
    check(c?.youtube_id && youtube.isConfigured(), 'LOOKUP', 'YouTube lookup unavailable');
    const gate = eligibility(db, [c.id]).get(c.id);
    check(gate.fingerprint === req.body.fingerprint && !gate.incomplete, 'STALE', 'Refresh the page first');
    const ev = (await fetchChannelEvidence(youtube, [c.youtube_id]))[c.youtube_id];
    if (!ev?.metrics || ev.failed) return { ok: false };
    check(eligibility(db, [c.id]).get(c.id)?.fingerprint === gate.fingerprint, 'STALE', 'Evidence changed');
    const quality = videoQuality(ev.metrics);
    require('../creator-reserve').hold(db.raw, c.id, quality);
    await db.exec(`INSERT INTO creator_evidence(channel_id,state,videos,checked_at) VALUES(?,'ready',?,?)
      ON CONFLICT(channel_id) DO UPDATE SET videos=excluded.videos, checked_at=excluded.checked_at`,
    [c.id, JSON.stringify(quality), nowIso()]);
    return { ok: true };
  }));
  r.post('/:market/video', handle(async req => {
    check(typeof req.body?.id === 'string' && marketOf(req.params.market), 'VIDEO', 'Choose a placement');
    await require('../promotion').link(db, deps.youtube, req.params.market, req.body);
    return { ok: true };
  }));
  r.post('/:market', handle(async req => {
    await db.transaction(async tx => {
      const { market } = req.params;
      const body = req.body || {};
      if (body.action==='track_sample' && body.design==='blind')
        check(deps.auth.negotiatorEnabled,'NEGOTIATOR','Configure an independent negotiator first');
      await apply(tx, market, body);
      if (['payment_import','payment_payee','payment_resolve','quality_rules','allocate_blind','loss_limits','limits', 'settle', 'attribution_fault', 'link_deal', 'commit', 'goal', 'resume_cost', 'open'].includes(body.action)) await policy.cycle(tx, market);
    });
    return { ok: true };
  }));
  return r;
};
