/**
 * KOL Agent: one run takes a market and a set of keywords and goes all the
 * way to queued emails, on its own:
 *
 *   plan     → the keyword agent picks and tunes keywords (when turned on)
 *   search   → new YouTube channels in the market (already-seen ones skipped)
 *   contacts → About text + recent video descriptions → email / WhatsApp
 *   score    → LLM fit score → P1 / P2 / P3
 *   draft    → personalised first email (our WhatsApp / Telegram in the signature)
 *   send     → queue under the market switch, batch and daily cap — or wait
 *              for the operator when auto-send is off
 *
 * This module is the orchestration only: the steps are injected, so the
 * order, stop-on-error, stop-on-request and the per-step log are tested
 * without YouTube, the LLM or a database. index.js supplies the real steps.
 */

// plan: the keyword agent (keyword-agent.js), skipped when it is off.
const STEPS = ['plan', 'search', 'contacts', 'score', 'draft', 'send'];

// Half in the local script, half in Roman script / English: creators title
// their videos both ways, so either half alone misses channels. Each keyword
// is one 100-unit YouTube search, so keep the lists short.
const DEFAULT_KEYWORDS = {
  PK: [
    'online earning app pakistan',
    'jazzcash easypaisa earning app',
    'paise kamane wali app',
    'آن لائن پیسے کمانے والی ایپ', // online money-earning app (Urdu)
    'گھر بیٹھے پیسے کمائیں', // earn money from home (Urdu)
    'جاز کیش ارننگ ایپ', // JazzCash earning app (Urdu)
  ],
  IN: [
    'online earning app india',
    'paise kamane wala app',
    'upi earning app',
    'पैसे कमाने वाला ऐप', // money-earning app (Hindi)
    'ऑनलाइन पैसे कैसे कमाएं', // how to earn money online (Hindi)
    'घर बैठे पैसे कमाएं', // earn money from home (Hindi)
  ],
  BD: [
    'bkash earning app',
    'online income bangla',
    'taka income app',
    'টাকা ইনকাম অ্যাপ', // taka income app (Bengali)
    'মোবাইল দিয়ে টাকা ইনকাম', // earn taka with your phone (Bengali)
    'বিকাশে টাকা ইনকাম', // income paid to bKash (Bengali)
  ],
};

const MARKETS = ['PK', 'IN', 'BD'];

const MAX_KEYWORDS = 20;
// Whole-project YouTube units per Pacific day, and one run's share of it.
const DEFAULT_DAILY_QUOTA_CAP = 8000;
const DEFAULT_RUN_QUOTA_BUDGET = 1000;
// A keyword retired as saturated is a candidate again after this many days.
const DEFAULT_SATURATION_COOLDOWN_DAYS = 30;

const intIn = (v, min, max, fallback) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};

/** Trimmed, de-duplicated, at most `max`; null when not a list. */
function cleanList(v, max = MAX_KEYWORDS) {
  if (!Array.isArray(v)) return null;
  const seen = new Set();
  const out = [];
  for (const k of v) {
    const t = String(k ?? '').trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out.slice(0, max);
}

/**
 * Each market keeps two keyword lists: `fixed` (set by a person) and
 * `agent` (managed by the keyword agent). Together at most 20 per market.
 * A run searches the chosen market's two lists.
 *
 * Settings saved before the per-market lists had one `keywords` list for
 * whichever market was chosen: it is read as that market's fixed list.
 */
function cleanAgentSettings(raw = {}) {
  const market = MARKETS.includes(raw.market) ? raw.market : 'PK';
  const markets = {};
  for (const m of MARKETS) {
    const src = (raw.markets && raw.markets[m]) || {};
    let fixed = cleanList(src.fixed);
    if (!raw.markets && m === market) fixed = cleanList(raw.keywords);
    if (!fixed || !fixed.length) fixed = [...DEFAULT_KEYWORDS[m]];
    const taken = new Set(fixed.map(k => k.toLowerCase()));
    const agent = (cleanList(src.agent) || []).filter(k => !taken.has(k.toLowerCase())).slice(0, Math.max(0, MAX_KEYWORDS - fixed.length));
    markets[m] = { fixed, agent };
  }
  const dailyCap = intIn(raw.daily_quota_cap, 100, 1000000, DEFAULT_DAILY_QUOTA_CAP);
  return {
    market,
    // The chosen market's fixed list, under the name the page always used.
    keywords: markets[market].fixed,
    markets,
    // Upper bound on new channels per run: the safety valve on quota,
    // LLM spend and the number of emails one run can create.
    max_new: Math.max(5, Math.min(100, parseInt(raw.max_new, 10) || 30)),
    schedule_enabled: !!raw.schedule_enabled,
    // The keyword agent (plan step) and its A/B split of the search budget.
    keyword_agent_enabled: !!raw.keyword_agent_enabled,
    // 04:00 UTC = 09:00 Pakistan
    schedule_hour_utc: Math.max(0, Math.min(23, Number.isInteger(raw.schedule_hour_utc) ? raw.schedule_hour_utc : 4)),
    daily_quota_cap: dailyCap,
    run_quota_budget: intIn(raw.run_quota_budget, 100, dailyCap, Math.min(DEFAULT_RUN_QUOTA_BUDGET, dailyCap)),
    saturation_cooldown_days: intIn(raw.saturation_cooldown_days, 1, 365, DEFAULT_SATURATION_COOLDOWN_DAYS),
  };
}

/** What is stored: the clean settings without the derived `keywords`. */
function storedAgentSettings(clean) {
  const { keywords, ...rest } = clean;
  return rest;
}

/** A market's search list in order, fixed first: [{ keyword, arm }]. */
function runKeywords(settings, market = settings.market) {
  const lists = settings.markets[market] || { fixed: [], agent: [] };
  return [
    ...lists.fixed.map(keyword => ({ keyword, arm: 'fixed' })),
    ...lists.agent.map(keyword => ({ keyword, arm: 'agent' })),
  ];
}

/** YouTube search.list costs 100 units per keyword. */
const estimateQuota = (keywords) => keywords.length * 100 + 60;

function newStepLog() {
  return STEPS.map(key => ({ key, status: 'pending', started_at: null, finished_at: null, count: null, detail: null, error: null }));
}

/**
 * Run the steps in order. Each step gets the shared context and returns
 * { count, detail, ...anything to pass on }. A thrown error stops the run;
 * a step may return { stop: true, status: 'waiting' } to end it cleanly
 * (e.g. "nothing new found", "waiting for the operator").
 *
 * @param {object} p
 * @param {object} p.steps        { search, contacts, score, draft, send } → async (ctx) => result
 * @param {(log:object) => Promise<void>} p.save   persist after every change
 * @param {() => Promise<boolean>} [p.shouldStop]  operator pressed stop
 * @param {object} p.ctx          initial context (settings, workspaceId, …)
 * @param {() => Date} [p.now]
 * @returns {Promise<{status, steps, ctx, error}>}
 */
async function executeRun({ steps, save, shouldStop = async () => false, ctx = {}, now = () => new Date(), previous = null }) {
  const log = { status: 'running', steps: previous ? structuredClone(previous) : newStepLog(), error: null };
  const unfinished=log.steps.findIndex(entry=>!['done','skipped'].includes(entry.status));
  if (previous && unfinished>=0) {
    for (const entry of log.steps.slice(unfinished)) Object.assign(entry,{status:'pending',error:null,finished_at:null});
  }
  await save(log,ctx);
  const at = () => now().toISOString();

  for (const entry of log.steps) {
    if (previous && ['done','skipped'].includes(entry.status)) continue;
    if (await shouldStop()) {
      entry.status = 'skipped';
      for (const rest of log.steps) if (rest.status === 'pending') rest.status = 'skipped';
      log.status = 'stopped';
      break;
    }
    entry.status = 'running';
    entry.started_at = at();
    await save(log,ctx);
    try {
      const r = (await steps[entry.key](ctx)) || {};
      Object.assign(ctx, r.pass || {});
      entry.count = r.count ?? null;
      entry.detail = r.detail ?? null;
      entry.status = r.status || 'done';
      entry.finished_at = at();
      if (r.stop) {
        for (const rest of log.steps) if (rest.status === 'pending') rest.status = 'skipped';
        log.status = r.runStatus || 'done';
        await save(log,ctx);
        return { ...log, ctx };
      }
    } catch (e) {
      entry.status = 'error';
      entry.error = String(e.message || e).slice(0, 500);
      entry.finished_at = at();
      for (const rest of log.steps) if (rest.status === 'pending') rest.status = 'skipped';
      log.status = 'error';
      log.error = `${entry.key}: ${entry.error}`;
      await save(log,ctx);
      return { ...log, ctx };
    }
    await save(log,ctx);
  }
  if (log.status === 'running') log.status = 'done';
  await save(log,ctx);
  return { ...log, ctx };
}

/**
 * Is a scheduled run due? Once per UTC day, at or after the configured hour,
 * and never while another run is going.
 */
function scheduleDue({ settings, lastScheduledAt, running, now = new Date() }) {
  if (!settings.schedule_enabled || running) return false;
  if (now.getUTCHours() < settings.schedule_hour_utc) return false;
  if (!lastScheduledAt) return true;
  return new Date(lastScheduledAt).toISOString().slice(0, 10) !== now.toISOString().slice(0, 10);
}

module.exports = {
  STEPS, MARKETS, DEFAULT_KEYWORDS, MAX_KEYWORDS, DEFAULT_DAILY_QUOTA_CAP, DEFAULT_RUN_QUOTA_BUDGET, DEFAULT_SATURATION_COOLDOWN_DAYS,
  cleanAgentSettings, storedAgentSettings, runKeywords, estimateQuota, newStepLog, executeRun, scheduleDue,
};
