const { fail } = require('./util');
const { listCandidates } = require('./channels');
const { outreachEmailOf } = require('./outreach');
const { marketOf } = require('./outreach-email');
const { sampleQuality } = require('./video-quality');
const { eligibility } = require('./eligibility');
const { analysisParams } = require('./roi-analysis');
const rank = require('./ranking');
const advancement = require('./creator-advancement');
const scoreMix = require('./score-mix');
const budgets = require('./trial-batches');
const tracks = require('./track-strategy');

async function context(db, market) {
  if (!marketOf(market)) throw fail('MARKET','Choose a market');
  const goal = await rank.goalOf(db, market);
  const { mature_weeks: weeks } = await analysisParams(db);
  const batch = budgets.latest(db, market);
  const placements = db.raw.prepare(`SELECT p.*, c.name FROM placements p JOIN channels c ON c.id=p.channel_id
    WHERE p.market=? ORDER BY p.signed_at DESC`).all(market);
  const strategy = tracks.build(db,market,goal,weeks,placements);
  const weights = rank.rankings(db, market, goal, placements);
  const promoted = advancement.existing(db, market, goal);
  const candidates = await listCandidates(db, 'country=?', [market]);
  const gates = eligibility(db, candidates.map(c => c.id), new Map([[market,strategy]]),true);
  const quality=require('./user-quality').reader(db,market);
  const creators = candidates.map(c => {
    const gate = gates.get(c.id);
    // Show the same quick check for older saved samples without changing
    // their review fingerprint or requesting refreshed channel data.
    const v = gate.videos;
    const videos = v?.alerts?.includes('spike') && !v.checks && Array.isArray(v.sample)
      ? { ...v, checks: sampleQuality(v.sample).checks } : v;
    const allocation = gate.allocation;
    const earned = gate.reserve || allocation?.pilot ? null : gate.tier && promoted.get(c.id);
    const tier = earned ? 'P1' : gate.tier;
    const block = earned && gate.block === 'p3' ? 'advanced_review' : gate.block;
    const base = rank.assignment(weights.find(x => x.tier === tier), c.id);
    const model = allocation && !earned && !gate.reserve && tracks.weights(strategy,allocation.track,allocation.pilot ? require('./priority').tierOf(allocation.original) : tier);
    if (allocation && !model) delete allocation.model;
    const w = model && base ? {...base,weights:model.weights,arm:null,experiment:null} : base;
    const fit = earned ? c.llm_score : scoreMix.fit(c.llm_score, c.relevance_score, w?.mix);
    const features = rank.features(fit, videos, goal);
    return {
      id: c.id, market, name: c.channel_name, youtube_id: c.youtube_id, titles: c.recent_titles.slice(0, 5),
      strategy: allocation, incomplete:gate.incomplete,
      reachable: !!outreachEmailOf(c).email, contact: c.email_status, tier, block,
      trial: gate.trial, risk: gate.risk, decision: gate.decision, fingerprint: gate.fingerprint,
      gambling: gate.gambling, otherRisk: gate.otherRisk,
      quality:quality.evaluate(c.id,tier,goal,weeks),
      risks: c.llm_risks, videos, features, fit, llm_score: c.llm_score, rule_score: c.relevance_score,
      advancement: earned, reserve: gate.reserve, subscribers: c.subscribers,
      rule_weight: earned || c.relevance_score == null ? 0 : w?.mix.rule ?? 0,
      score: w && !gate.incomplete ? rank.score(features, w.weights) : null,
      version: w?.version, weights: w?.weights, rank_arm: w?.arm, rank_experiment: w?.experiment,
    };
  });
  return { market, goal, weeks, batch, placements, weights, creators, strategy,
    user_quality:{rule:quality.rule,product:quality.product,observations:quality.observations.map(row=>({
      placement_id:row.id,sample_id:row.sample_id,as_of:row.as_of,activated:row.activated,
      eligible7:row.eligible7,retained7:row.retained7,repeat_users:row.repeat_users,
      retention:row.retention,repeat:row.repeat,mature:row.mature,status:row.status,source:row.source
    }))}};
}

module.exports = { context };
