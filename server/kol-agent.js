/**
 * KOL Agent: one run takes a market and a set of keywords and goes all the
 * way to queued emails, on its own:
 *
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

const STEPS = ['search', 'contacts', 'score', 'draft', 'send'];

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

function cleanAgentSettings(raw = {}) {
  const market = MARKETS.includes(raw.market) ? raw.market : 'PK';
  const kw = Array.isArray(raw.keywords)
    ? raw.keywords.map(k => String(k).trim()).filter(Boolean).slice(0, 20)
    : [];
  return {
    market,
    keywords: kw.length ? kw : DEFAULT_KEYWORDS[market],
    // Upper bound on new channels per run: the safety valve on quota,
    // LLM spend and the number of emails one run can create.
    max_new: Math.max(5, Math.min(100, parseInt(raw.max_new, 10) || 30)),
    schedule_enabled: !!raw.schedule_enabled,
    // 04:00 UTC = 09:00 Pakistan
    schedule_hour_utc: Math.max(0, Math.min(23, Number.isInteger(raw.schedule_hour_utc) ? raw.schedule_hour_utc : 4)),
  };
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
async function executeRun({ steps, save, shouldStop = async () => false, ctx = {}, now = () => new Date() }) {
  const log = { status: 'running', steps: newStepLog(), error: null };
  await save(log);
  const at = () => now().toISOString();

  for (const entry of log.steps) {
    if (await shouldStop()) {
      entry.status = 'skipped';
      for (const rest of log.steps) if (rest.status === 'pending') rest.status = 'skipped';
      log.status = 'stopped';
      break;
    }
    entry.status = 'running';
    entry.started_at = at();
    await save(log);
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
        await save(log);
        return { ...log, ctx };
      }
    } catch (e) {
      entry.status = 'error';
      entry.error = String(e.message || e).slice(0, 500);
      entry.finished_at = at();
      for (const rest of log.steps) if (rest.status === 'pending') rest.status = 'skipped';
      log.status = 'error';
      log.error = `${entry.key}: ${entry.error}`;
      await save(log);
      return { ...log, ctx };
    }
    await save(log);
  }
  if (log.status === 'running') log.status = 'done';
  await save(log);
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

module.exports = { STEPS, MARKETS, DEFAULT_KEYWORDS, cleanAgentSettings, estimateQuota, newStepLog, executeRun, scheduleDue };
