/**
 * Outreach priority for discovery candidates.
 *
 * The score sets the legacy tier. Outreach eligibility is checked separately
 * in eligibility.js. A low score alone is not a brand safety finding.
 *   P1  score >= 70  — contact first, offer the higher fee
 *   P2  45..69       — regular
 *   P3  < 45         — contact last, offer the lower fee
 *
 * The score is the LLM review when there is one, otherwise the rule score.
 * The two aren't on the same scale (the rule score runs high: on the first
 * real job it put 16 of the top 20 at >= 70, the LLM 10), so AI-scored rows
 * always rank ahead of rule-only ones and the source is reported per row.
 */

const BANDS = [
  { tier: 'P1', min: 70 },
  { tier: 'P2', min: 45 },
  { tier: 'P3', min: -Infinity },
];

function tierOf(score) {
  return BANDS.find(b => score >= b.min).tier;
}

/** @returns {{priority:'P1'|'P2'|'P3', priority_score:number, priority_source:'ai'|'rule'}} */
function priorityOf(row) {
  const ai = row.llm_status === 'done' && row.llm_score !== null && row.llm_score !== undefined;
  const score = Math.round(Number(ai ? row.llm_score : row.relevance_score) || 0);
  return { priority: tierOf(score), priority_score: score, priority_source: ai ? 'ai' : 'rule' };
}

const annotate = r => ({ ...r, ...priorityOf(r) });
const byScore = (a, b) => (a.priority_source === 'ai' ? 0 : 1) - (b.priority_source === 'ai' ? 0 : 1)
  || b.priority_score - a.priority_score;
const compare = (a, b) => byScore(a, b) || (b.subscribers || 0) - (a.subscribers || 0);

/** Historical scores and the original tier at signing. */
function rankCandidates(rows) {
  return rows.map(annotate).sort(compare);
}

// Historical reports keep their original scoring source. Live selection can
// use a validated blend within the same risk tier and keeps the same holds.
async function rankLive(db, rows) {
  const ranking = require('./ranking');
  const { fit } = require('./score-mix');
  const goals = new Map(), versions = new Map(), promoted = new Map();
  const limited = new Set(db.raw.prepare('SELECT channel_id FROM creator_reserves').all().map(r => r.channel_id));
  const strategy = require('./track-strategy');
  const plans = new Map();
  const channels = db.raw.prepare('SELECT found_keyword FROM channels WHERE id=?');
  const ranked = rows.map(annotate);
  for (const c of ranked) {
    if (c.priority_source !== 'ai' || !c.country) continue;
    if (!goals.has(c.country)) {
      const goal = await ranking.goalOf(db, c.country);
      goals.set(c.country, goal);
      const params = await require('./roi-analysis').analysisParams(db);
      plans.set(c.country,strategy.build(db,c.country,goal,params.mature_weeks));
      promoted.set(c.country, require('./creator-advancement').existing(db, c.country, goal));
    }
    const plan = plans.get(c.country);
    if (plan) {
      const a = strategy.allocation(plan,c.id,channels.get(c.id)?.found_keyword);
      const model = strategy.weights(plan,a.track,c.priority);
      if (model && !limited.has(c.id) && !promoted.get(c.country).has(c.id)) {
        const v = db.raw.prepare('SELECT videos FROM creator_evidence WHERE channel_id=?').get(c.id);
        const version = ranking.assignment(ranking.current(db,c.country,goals.get(c.country),c.priority),c.id);
        const features = ranking.features(fit(c.llm_score,c.relevance_score,version.mix),require('./util').parseJson(v?.videos),goals.get(c.country));
        if (features) {
          c.priority_score = ranking.score(features,model.weights);
          if (!a.pilot) continue;
        }
      }
      if (a.pilot) { c.priority = 'P3'; continue; }
    }
    if (limited.has(c.id)) {
      c.priority = 'P3';
      c.reserve_only = true;
      continue;
    }
    if (promoted.get(c.country).has(c.id)) {
      c.priority = 'P1';
      c.advanced_from = 'P3';
      continue;
    }
    if (c.relevance_score == null) continue;
    const key = c.country + ':' + c.priority;
    if (!versions.has(key)) versions.set(key, ranking.current(db, c.country, goals.get(c.country), c.priority));
    const w = ranking.assignment(versions.get(key), c.id);
    c.rule_weight = w.mix.rule;
    if (w.mix.rule) c.priority_score = fit(c.llm_score, c.relevance_score, w.mix);
  }
  const growth = require('./channel-growth');
  const read = growth.reader(db, new Date().toISOString());
  const trends = new Map();
  const observed = id => {
    if (!trends.has(id)) trends.set(id, read(id));
    return trends.get(id);
  };
  return ranked.sort((a, b) => (a.priority_source === 'ai' && b.priority_source === 'ai'
    ? a.priority.localeCompare(b.priority) : 0) || byScore(a, b) ||
    growth.comparePotential(observed(a.id), observed(b.id)));
}

/** Tier counts over AI-scored rows, plus how many still only have a rule score. */
function summarizePriorities(ranked) {
  const out = { P1: 0, P2: 0, P3: 0, unreviewed: 0 };
  for (const r of ranked) {
    if (r.priority_source === 'ai') out[r.priority]++;
    else out.unreviewed++;
  }
  return out;
}

module.exports = { BANDS, tierOf, priorityOf, rankCandidates, rankLive, summarizePriorities };
