/**
 * Adjacent audiences are hypotheses about who might try a task app. A
 * topic describes the search, never a verified category of its results.
 * Keep the query stable per market so paging and attribution still work.
 */
const { parseJson } = require('./util');
const { inList } = require('./db');
const { candidatesByIds } = require('./channels');
const { rankCandidates } = require('./priority');
const { outreachEmailOf } = require('./outreach');

const TOPICS = [
  {
    id: 'games', audience: 'Mobile players who try new casual games',
    PK: 'mobile game reviews Urdu', IN: 'मोबाइल गेम रिव्यू', BD: 'মোবাইল গেম রিভিউ',
  },
  {
    id: 'android', audience: 'Android users who install and compare utility apps',
    PK: 'Android tips Urdu', IN: 'Android टिप्स हिंदी', BD: 'অ্যান্ড্রয়েড টিপস বাংলা',
  },
  {
    id: 'study', audience: 'Students who try study tools on their phones',
    PK: 'study apps for students Urdu', IN: 'पढ़ाई के लिए ऐप', BD: 'পড়াশোনার অ্যাপ',
  },
];

/**
 * The fixed arm is our baseline: two consecutive low-yield runs in this
 * market, with ALL fixed searches completed. Do not skip over a failure,
 * quota stop or a run without the split. An outage can look like saturation.
 */
function lowYield(db, market, runId, threshold, includePlain = false) {
  const last = db.raw.prepare(
    `SELECT r.id, r.created_at, r.status, r.steps, s.status AS search_status, s.error
     FROM agent_runs r LEFT JOIN searches s ON s.id = r.search_id
     WHERE r.market = ? AND r.id != ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 2`
  ).all(market, runId);
  if (last.length < 2) return null;
  const evidence = [];
  for (const r of last) {
    if (r.status !== 'done' || r.search_status !== 'complete' || r.error) return null;
    const step = parseJson(r.steps, []).find(s => s.key === 'search');
    const plan = step?.detail;
    const fixed = plan?.arms?.fixed;
    const plain = includePlain && !plan?.arms;
    if (step?.status !== 'done' || !plan || plan.quota_exhausted || (!plain && !fixed?.keywords?.length)) return null;
    const units = plain ? plan.quota_used : fixed.units;
    const added = plain ? plan.new : fixed.new;
    if (!Number.isFinite(units) || units < 100 || !Number.isInteger(added) || added < 0 ||
        added * 100 >= threshold * units) return null;
    evidence.push({ new: added, units, ...(includePlain ? { id: r.id, at: r.created_at } : {}) });
  }
  return evidence;
}

/** No observations is a valid cold start. Never count a pending page as a
 * miss. Keep the direction open while safe P3s still await evaluation. */
function options(market, events, { now, cooldownMs, blocked }) {
  const choices = [];
  for (const { id, audience, [market]: keyword } of TOPICS) {
    if (blocked(keyword)) continue;
    const last = events.get(keyword.normalize('NFC').toLowerCase())?.find(e => e.adjacent && !e.incomplete);
    if (last?.pending || (last && !last.qualified && !last.explorable && now - Date.parse(last.at) < cooldownMs)) continue;
    choices.push({
      id, audience, keyword,
      last: last ? { page: last.page, new: last.new, qualified: last.qualified, r0: last.r0 } : null,
    });
  }
  return choices;
}

const qualified = (r, gate) => r?.priority_source === 'ai' && !gate?.risk && !gate?.incomplete && !gate?.reserve &&
  gate?.decision !== 'reject' && r.priority !== 'P3' && !!outreachEmailOf(r).email;

/** Recompute on read. The search count in the plan precedes A/B attribution;
 * both attribution and scores can be unavailable when the plan is written. */
async function outcome(db, runId, keyword) {
  const found = db.raw.prepare(
    "SELECT id, queued_at FROM channels WHERE found_run_id = ? AND found_keyword = ? AND arm = 'agent'"
  ).all(runId, keyword);
  const gates = require('./eligibility').eligibility(db, found.map(r => r.id));
  const rows = rankCandidates(await candidatesByIds(db, found.map(r => r.id)));
  return {
    new: found.length,
    pending: found.filter(r => r.queued_at).length,
    scored: rows.filter(r => r.priority_source === 'ai').length,
    qualified: rows.filter(r => qualified(r, gates.get(r.id))).map(r => ({ name: r.channel_name, tier: r.priority, youtube_id: r.youtube_id })),
  };
}

/** Use the original discovery run even when the channel was queued for days. */
function trialChannelIds(db, ids) {
  if (!ids.length) return new Set();
  const rows = db.raw.prepare(
    `SELECT c.id FROM channels c JOIN agent_runs r ON r.id = c.found_run_id
     WHERE c.id IN (${inList(ids)}) AND c.arm = 'agent'
       AND c.found_keyword = json_extract(r.steps, '$[0].detail.adjacent.keyword')`
  ).all(...ids);
  return new Set(rows.map(r => r.id));
}

module.exports = { TOPICS, lowYield, options, qualified, outcome, trialChannelIds };
