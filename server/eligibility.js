const { createHash } = require('crypto');
const { parseJson } = require('./util');
const { inList } = require('./db');
const { tierOf } = require('./priority');
const { GAMBLING, UNSAFE } = require('./offerwall-fit');

function gamblingSignal(r) {
  return [r.name,r.description,r.recent_titles,r.risks,r.reasons].some(value => GAMBLING.test(value || '')) ||
    parseJson(r.fit_flags, []).includes('gambling_review');
}

// Editing the email is separate from reviewing the creator. Ambiguous
// matches (e.g. a warning about a scam) always need human review.
function assess(r) {
  const gambling = gamblingSignal(r);
  // Older rules grouped gambling with all other risks. Only separate a
  // legacy flag if its saved reason actually identifies a gambling match.
  const legacy = gambling && parseJson(r.fit_reasons, []).some(reason =>
    typeof reason === 'string' && reason.startsWith('brand-safety risk:') && GAMBLING.test(reason));
  const otherRisk = (parseJson(r.fit_flags, []).includes('brand_safety') && !legacy) ||
    /诈骗|色情|成人内容|黑客|骗局|高利贷|破解|品牌安全|scam|adult content|mod apk|crypto pump|loan app/i.test(r.risks || '') ||
    (gambling && [r.name,r.description,r.recent_titles,r.risks].some(v => UNSAFE.test(v || '')));
  const ai = r.status === 'done' && r.score != null;
  const tier = ai ? tierOf(r.score) : null;
  const trial = !!r.trial;
  const videos = parseJson(r.videos, null);
  const incomplete = !!(r.queued_at || (r.state && r.state !== 'ready') ||
    (r.found_run_id && (!r.checked || !ai)) || (r.status && !ai));
  const key = [tier, r.score, r.scored_at, r.country, r.description, r.recent_titles, r.fit_flags, r.risks, r.state, trial, r.videos];
  if (gambling) key.push('gambling_review',r.name,r.reasons,otherRisk);
  if (r.allocation) key.push(r.allocation.revision,r.allocation.track,r.allocation.bucket,r.allocation.pilot,r.allocation.model);
  if (r.phase) key.push(r.phase, r.held_at, r.rechecked_at);
  const fingerprint = createHash('sha256').update(JSON.stringify(key)).digest('hex');
  // Rejection persists. New scores or evidence invalidate approval.
  const decision = r.decision === 'reject' || r.fingerprint === fingerprint ? r.decision : null;
  const risk = otherRisk || (gambling && !['approve','clear','sample'].includes(decision));
  let block = null;
  if (decision === 'reject') block = 'rejected';
  else if (incomplete) block = 'incomplete';
  else if (decision !== 'approve') {
    if (risk && !['clear', 'sample'].includes(decision)) block = 'brand_safety';
    else if (tier === 'P3') block = decision === 'sample' ? 'sample' : 'p3';
    else if (trial) block = 'adjacent_review';
    else if (videos?.alerts?.length) block = 'anomaly';
  }
  if (r.allocation?.pilot && !risk && !incomplete && tier && decision !== 'reject') {
    if (decision !== 'approve') block = videos?.alerts?.length ? 'anomaly' : 'sample';
  }
  const blindTier = ['failure','blind'].includes(r.allocation?.arm) && tier && tierOf(r.allocation.original);
  return { tier:blindTier || (r.allocation?.pilot && tier ? 'P3' : tier), risk, gambling, otherRisk, trial, incomplete, videos, decision, fingerprint, block, attempts: r.attempts || 0 };
}

function eligibility(db, ids = null, plans = new Map(), negotiation = false) {
  if (ids && !ids.length) return new Map();
  require('./decline-review').collect(db);
  const preferences=require('./contact-preferences').reader(db);
  const rows = db.raw.prepare(`
    SELECT c.manual_email,mail.to_email,contacts.data contacts,c.id, c.name, c.country, c.found_keyword, c.description, c.recent_titles, c.fit_flags, c.fit_reasons, c.found_run_id, c.queued_at,
      x.checked_at AS checked, s.status, s.score, s.risks, s.reasons, s.scored_at,
      e.state, e.videos, e.attempts, v.decision, v.fingerprint,
      h.market AS held_market, h.phase, h.held_at, h.evidence, h.requested_at, h.checked_at AS rechecked_at, h.result,
      (c.arm = 'agent' AND c.found_keyword = json_extract(a.steps, '$[0].detail.adjacent.keyword')) AS trial
    FROM channels c LEFT JOIN emails mail ON mail.channel_id=c.id
    LEFT JOIN channel_contacts contacts ON contacts.channel_id=c.id
    LEFT JOIN channel_contacts x ON x.channel_id = c.id
    LEFT JOIN scores s ON s.channel_id = c.id
    LEFT JOIN agent_runs a ON a.id = c.found_run_id AND json_valid(a.steps)
    LEFT JOIN creator_evidence e ON e.channel_id = c.id
    LEFT JOIN creator_reviews v ON v.channel_id=c.id
    LEFT JOIN creator_reserves h ON h.channel_id=c.id
    ${ids ? 'WHERE c.id IN (' + inList(ids) + ')' : ''}`).all(...(ids || []));
  const batches = new Map();
  const declined = new Set(db.raw.prepare(`SELECT DISTINCT e.channel_id FROM decline_reviews d JOIN emails e ON e.id=d.email_id
    WHERE d.decision IN ('hold','pending') AND d.reason<>'optout'`).all().map(r=>r.channel_id));
  const policies = new Map();
  const controlled = new Set(db.raw.prepare(`SELECT b.channel_id FROM blind_cases b
    JOIN track_trials t ON t.cohort=b.cohort AND t.channel_id=b.channel_id
    WHERE t.placement_id IS NULL OR ?=0`).all(Number(negotiation)).map(r => r.channel_id));
  const strategy = require('./track-strategy');
  const weeks = require('./roi-analysis').cleanAnalysisParams(parseJson(db.raw.prepare("SELECT value FROM settings WHERE key='analysis'").get()?.value,{})).mature_weeks;
  return new Map(rows.map(r => {
    if (r.country && !plans.has(r.country)) plans.set(r.country,strategy.build(db,r.country,strategy.currentGoal(db,r.country),weeks));
    const p = plans.get(r.country);
    if (p) {
      r.allocation = strategy.allocation(p,r.id,r.found_keyword);
      r.allocation.model = strategy.weights(p,r.allocation.track,tierOf(r.allocation.original ?? r.score))?.id;
    }
    const gate = assess(r);
    if (r.allocation) gate.allocation = r.allocation;
    if (gate.tier === 'P3' || r.phase || r.allocation?.pilot) {
      if (!batches.has(r.country)) {
        const goal = parseJson(db.raw.prepare('SELECT value FROM settings WHERE key=?').get('goal_' + r.country)?.value, 'growth');
        batches.set(r.country, { goal, batch: require('./trial-batches').latest(db, r.country) });
      }
      const { batch, goal } = batches.get(r.country);
      if (r.phase && gate.decision !== 'reject') {
        const reviewed = parseJson(r.result);
        const age = Date.now() - Date.parse(r.rechecked_at);
        const fresh = age >= 0 && age <= 9 * 86400000;
        const passed = r.phase === 'trial' && r.country === r.held_market && fresh && reviewed?.quality != null;
        const remaining = passed && batch?.goal === goal ? require('./creator-reserve').trialBalance(db, batch, r.id) : 0;
        gate.reserve = { phase: r.phase, held_at: r.held_at, requested_at: r.requested_at, checked_at: r.rechecked_at,
          evidence: parseJson(r.evidence, []), remaining };
        if (!passed || gate.incomplete || !gate.tier || gate.risk) {
          if (gate.block !== 'brand_safety') gate.block = 'reserve';
        }
        else {
          gate.tier = 'P3';
          gate.videos = reviewed;
          gate.block = gate.trial && gate.decision !== 'approve' ? 'adjacent_review' : remaining ? null : 'reserve_budget';
        }
      }
      if (r.allocation?.pilot && !gate.block && (batch?.status !== 'open' || batch.goal !== goal)) gate.block = 'pilot_budget';
      if (!gate.block && batch?.status === 'paused') gate.block = 'paused';
    }
    if (r.allocation && !gate.block && !r.allocation.remaining) gate.block = 'track_budget';
    if (r.country) {
      if (!policies.has(r.country)) policies.set(r.country, require('./cost-policy').gateFor(db, r.country));
      gate.block = policies.get(r.country)(r.id, gate.tier) || gate.block;
    }
    if (controlled.has(r.id) && (!negotiation || !r.allocation?.pilot) && !gate.block) gate.block='blind';
    const address=r.to_email || r.manual_email || parseJson(r.contacts,{})?.emails?.[0]?.value;
    if (preferences.blocked(r.id,address)) gate.block='reply_decline';
    else if (declined.has(r.id) && !gate.block) gate.block='reply_decline';
    return [r.id, gate];
  }));
}

const blocked = (db, id, email) => {
  const gate=eligibility(db,[id]).get(id)?.block;
  return (email && require('./contact-preferences').reader(db).blocked(id,email)) ? 'reply_decline' : gate;
};
// Older fixed-arm errors had no keyword attribution. Conservatively omit
// those runs from performance estimates but keep the billed quota visible.
function failedPages(db) {
  const failed = new Set();
  for (const r of db.raw.prepare(`SELECT s.run_id, s.status, s.error, a.steps
    FROM searches s JOIN agent_runs a ON a.id = s.run_id`).all()) {
    if (r.status !== 'complete' || r.error) failed.add(r.run_id);
    const plan = parseJson(r.steps, [])?.[0]?.detail;
    for (const q of plan?.searched || []) if (q.errors) failed.add(r.run_id + ':' + q.keyword);
    if (plan?.adjacent?.status === 'failed') failed.add(r.run_id + ':' + plan.adjacent.keyword);
  }
  return (run, keyword) => failed.has(run) || failed.has(run + ':' + keyword);
}

module.exports = { eligibility, blocked, failedPages, gamblingSignal };
