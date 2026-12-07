/**
 * The KOL Agent's real steps, handed to kol-agent.js's executeRun:
 *
 *   search   YouTube for the market's keywords; channels seen before are
 *            skipped, at most `max_new` new ones are kept
 *   contacts About text + recent uploads → email / WhatsApp / Telegram
 *   score    LLM fit review → P1 / P2 / P3
 *   draft    AI first email for every new channel with an email
 *   send     what got queued, or why it is waiting
 *
 * Every step reuses what the Discovery and Outreach pages call one by one.
 */
const kolAgent = require('./kol-agent');
const ch = require('./channels');
const out = require('./outreach');
const priority = require('./priority');
const { searchChannels } = require('./youtube-discovery');
const { getSetting, setSetting } = require('./settings');
const { fail, newId, nowIso, parseJson } = require('./util');
const { marketOf } = require('./outreach-email');
const kw = require('./keyword-changes');

async function getAgentSettings(db) {
  return kolAgent.cleanAgentSettings(await getSetting(db, 'agent', {}));
}

/**
 * Save a patch. `keywords` is the fixed list of `market` (or of the chosen
 * market); `markets` sets lists directly. Other markets' lists are kept.
 * Every keyword added or retired is logged in keyword_changes.
 * @param opts { actor: 'human' | 'agent', reason, runId }
 */
async function saveAgentSettings(db, patch, { actor = 'human', reason = null, runId = null } = {}) {
  const cur = await getAgentSettings(db);
  const next = { ...cur, markets: JSON.parse(JSON.stringify(cur.markets)) };
  for (const k of ['market', 'max_new', 'schedule_enabled', 'schedule_hour_utc', 'daily_quota_cap', 'run_quota_budget']) {
    if (patch[k] !== undefined && patch[k] !== null) next[k] = patch[k];
  }
  if (patch.markets && typeof patch.markets === 'object') {
    for (const m of kolAgent.MARKETS) {
      for (const arm of kw.ARMS) if (Array.isArray(patch.markets[m]?.[arm])) next.markets[m][arm] = patch.markets[m][arm];
    }
  }
  if (Array.isArray(patch.keywords)) {
    const m = kolAgent.MARKETS.includes(patch.market) ? patch.market : cur.market;
    next.markets[m].fixed = patch.keywords;
  }
  const clean = kolAgent.cleanAgentSettings(next);
  const changes = kw.diffKeywords(cur, clean);
  await db.transaction(async (tx) => {
    await setSetting(tx, 'agent', kolAgent.storedAgentSettings(clean));
    if (changes.length) await kw.recordChanges(tx, changes, { actor, reason, runId });
  });
  return clean;
}

/** Undo one keyword change (once): the inverse is applied and logged. */
async function rollbackKeywordChange(db, id, { actor = 'human' } = {}) {
  const c = await db.queryOne('SELECT * FROM keyword_changes WHERE id = ?', [id]);
  if (!c) throw fail('CHANGE_NOT_FOUND', 'Keyword change not found', 404);
  if (await db.queryOne('SELECT id FROM keyword_changes WHERE reverts_id = ?', [id])) throw fail('ALREADY_REVERTED', 'This change was already undone', 409);
  const inv = kw.inverseOf(c);
  const cur = await getAgentSettings(db);
  const list = cur.markets[c.market]?.[c.arm];
  if (!list) throw fail('BAD_CHANGE', 'Unknown market or list');
  const has = list.some(k => k.toLowerCase() === c.keyword.toLowerCase());
  if ((inv.action === 'add' && has) || (inv.action === 'retire' && !has)) throw fail('NOTHING_TO_UNDO', 'The keyword list already reflects this', 409);
  const nextList = inv.action === 'add' ? [...list, c.keyword] : list.filter(k => k.toLowerCase() !== c.keyword.toLowerCase());
  const next = kolAgent.cleanAgentSettings({ ...cur, markets: { ...cur.markets, [c.market]: { ...cur.markets[c.market], [c.arm]: nextList } } });
  if (inv.action === 'add' && !next.markets[c.market][c.arm].some(k => k.toLowerCase() === c.keyword.toLowerCase())) {
    throw fail('KEYWORD_LIMIT', 'The market already has 20 keywords', 409);
  }
  await db.transaction(async (tx) => {
    await setSetting(tx, 'agent', kolAgent.storedAgentSettings(next));
    await kw.recordChanges(tx, [inv], { actor, reason: `undo #${id}`, revertsId: id });
  });
  return next;
}

/** The project's daily YouTube cap, read synchronously for the quota check. */
function agentQuotaCap(db) {
  try {
    const row = db.raw.prepare("SELECT value FROM settings WHERE key = 'agent'").get();
    return kolAgent.cleanAgentSettings(row ? JSON.parse(row.value) : {}).daily_quota_cap;
  } catch {
    return kolAgent.DEFAULT_DAILY_QUOTA_CAP;
  }
}

/**
 * @param settings  { market, keywords: [{ keyword, arm }], max_new }
 */
function agentSteps(deps, settings, runId) {
  const { db, youtube, llm, quota } = deps;
  const words = settings.keywords.map(k => k.keyword);
  const armOf = new Map(settings.keywords.map(k => [k.keyword, k.arm]));
  return {
    async search() {
      if (!youtube.isConfigured()) throw new Error('YOUTUBE_API_KEY not configured');
      const before = quota.status().used;
      const searchId = await ch.createSearch(db, { source: 'agent', runId, markets: [settings.market], keywords: words });
      const res = await searchChannels(youtube, { keywords: words, markets: [settings.market], minSubscribers: 1000, strictCountry: true });
      const saved = await ch.upsertChannels(db, {
        searchId, runId, channels: res.channels, maxNew: settings.max_new, armOf: (k) => armOf.get(k) || 'fixed',
      });
      const used = quota.status().used - before;
      await ch.finishSearch(db, searchId, {
        status: res.stopped === 'quota' ? 'partial' : 'complete', found: res.channels.length, newChannels: saved.inserted.length,
        dropped: res.dropped_outside_market, quotaUsed: used, error: res.errors.join('; ').slice(0, 500) || null,
      });
      await db.exec('UPDATE agent_runs SET search_id = ? WHERE id = ?', [searchId, runId]);
      const detail = {
        found: res.channels.length,
        duplicates: saved.seen.length,
        over_limit: saved.over_limit,
        quota_used: used,
        ...(res.stopped === 'quota' ? { quota_exhausted: true } : {}),
      };
      // The day's quota is used up: stop here, as a finished run with its
      // own status, not an error (nothing is wrong, tomorrow it goes on).
      if (res.stopped === 'quota' && !saved.inserted.length) {
        return { count: 0, detail, stop: true, status: 'stopped', runStatus: 'quota_exhausted' };
      }
      if (!res.channels.length && res.errors.length) throw new Error(res.errors[0]);
      if (!saved.inserted.length) return { count: 0, detail, stop: true };
      return { count: saved.inserted.length, detail, pass: { channelIds: saved.inserted } };
    },

    async contacts(ctx) {
      const rows = await ch.candidatesByIds(db, ctx.channelIds);
      const before = quota.status().used;
      const { evidence } = await deps.enrich(rows);
      const after = await ch.candidatesByIds(db, ctx.channelIds);
      const withEmail = after.filter(r => out.outreachEmailOf(r).email).length;
      const any = after.filter(r => r.primary_channel && r.primary_channel !== 'none').length;
      return {
        count: withEmail,
        detail: { checked: rows.length, with_email: withEmail, other_only: any - withEmail, none: rows.length - any, quota_used: quota.status().used - before },
        pass: { evidence },
      };
    },

    async score(ctx) {
      if (!llm.isConfigured()) throw new Error('No LLM configured (OPENAI_API_KEY)');
      const rows = await ch.candidatesByIds(db, ctx.channelIds);
      const r = await deps.reviewChannels(rows, { evidence: ctx.evidence });
      const after = await ch.candidatesByIds(db, ctx.channelIds);
      const tiers = priority.summarizePriorities(priority.rankCandidates(after));
      return {
        count: r.reviewed,
        detail: { ...tiers, errors: r.errors, cost_usd: r.model ? llm.costUsd(r.model, r.input_tokens, r.output_tokens) : 0 },
      };
    },

    async draft(ctx) {
      // Unknown country = not one of our markets: no email, no LLM spend.
      const rows = (await ch.candidatesByIds(db, ctx.channelIds))
        .filter(r => out.outreachEmailOf(r).email && !r.email_id && marketOf(r.country));
      if (!rows.length) return { count: 0, detail: { drafted: 0, reason: 'no_email' }, stop: true };
      const d = await out.draftOutreach(deps, rows);
      return {
        count: d.drafted,
        detail: { drafted: d.drafted, flagged: d.flagged, errors: d.errors, scheduled: d.scheduled, cost_usd: d.model ? llm.costUsd(d.model, d.input_tokens, d.output_tokens) : 0 },
      };
    },

    async send(ctx) {
      const settingsOut = await out.getOutreachSettings(db);
      const sender = (await out.marketSenders(deps, settingsOut)).markets[settings.market] || { configured: false };
      const rows = (await ch.candidatesByIds(db, ctx.channelIds)).filter(r => r.email_id);
      const queued = rows.filter(r => ['scheduled', 'sending', 'sent'].includes(r.email_status)).length;
      const waiting = rows.filter(r => r.email_status === 'draft').length;
      const reason = !sender.configured ? 'no_sender'
        : !settingsOut.send_markets.includes(settings.market) ? 'market_paused'
          : !settingsOut.auto_send ? 'needs_confirmation'
            : waiting ? 'flagged_or_other_market' : null;
      return {
        count: queued,
        status: waiting ? 'waiting' : 'done',
        detail: { queued, waiting, reason, daily_cap: settingsOut.daily_cap },
      };
    },
  };
}

const runRow = (r) => (r ? {
  id: r.id,
  status: r.status,
  trigger: r.trigger_type,
  market: r.market,
  keywords: parseJson(r.keywords, []),
  max_new: r.max_new,
  steps: parseJson(r.steps, kolAgent.newStepLog()),
  search_id: r.search_id,
  error: r.error,
  created_at: r.created_at,
  finished_at: r.finished_at,
} : null);

/**
 * Start a run in the background. Only one at a time.
 * @param market  defaults to the market chosen in the settings
 * @returns {Promise<{ id, done: Promise }>}
 */
async function startRun(deps, trigger = 'manual', market = null) {
  const { db, tasks, quota } = deps;
  if (await db.queryOne("SELECT id FROM agent_runs WHERE status = 'running'")) throw fail('AGENT_RUNNING', 'An agent run is already going', 409);
  const all = await getAgentSettings(db);
  if (market && !kolAgent.MARKETS.includes(market)) throw fail('BAD_MARKET', 'Unknown market');
  const m = market || all.market;
  const settings = { market: m, keywords: kolAgent.runKeywords(all, m), max_new: all.max_new };
  const id = newId();
  await db.exec(
    `INSERT INTO agent_runs (id, status, trigger_type, market, keywords, max_new, steps, created_at)
     VALUES (?, 'running', ?, ?, ?, ?, ?, ?)`,
    [id, trigger, m, JSON.stringify(settings.keywords.map(k => k.keyword)), settings.max_new, JSON.stringify(kolAgent.newStepLog()), nowIso()]
  );
  // Every YouTube call of the run is booked under it and its market.
  const tagged = (fn) => (quota?.tagged ? quota.tagged({ runId: id, market: m }, fn) : fn());
  const done = tasks.run(`agent run ${id}`, () => tagged(async () => {
    try {
      await kolAgent.executeRun({
        steps: agentSteps(deps, settings, id),
        ctx: {},
        shouldStop: async () => !!(await db.queryOne('SELECT stop_requested FROM agent_runs WHERE id = ?', [id]))?.stop_requested,
        save: async (log) => {
          await db.exec(
            'UPDATE agent_runs SET status = ?, steps = ?, error = ?, finished_at = COALESCE(finished_at, ?) WHERE id = ?',
            [log.status, JSON.stringify(log.steps), log.error, log.status !== 'running' ? nowIso() : null, id]
          );
        },
      });
    } catch (e) {
      await db.exec("UPDATE agent_runs SET status = 'error', error = ?, finished_at = ? WHERE id = ?", [String(e.message).slice(0, 500), nowIso(), id]);
    }
  }));
  return { id, done };
}

async function requestStop(db, id) {
  const r = await db.exec("UPDATE agent_runs SET stop_requested = 1 WHERE id = ? AND status = 'running'", [id]);
  if (!r.changes) throw fail('NOT_RUNNING', 'No running run with that id', 404);
  return { ok: true };
}

/** Runs a restart cut short are marked as such. */
async function markInterrupted(db) {
  return db.exec("UPDATE agent_runs SET status = 'error', error = 'Interrupted by a server restart', finished_at = ? WHERE status = 'running'", [nowIso()]);
}

/**
 * One check of the daily schedule: each market once a day, in order
 * (PK, IN, BD). Runs never overlap, so the markets go one after another
 * across ticks.
 */
async function scheduleTick(deps, now = new Date()) {
  const { db } = deps;
  const settings = await getAgentSettings(db);
  if (!settings.schedule_enabled) return null;
  const running = !!(await db.queryOne("SELECT id FROM agent_runs WHERE status = 'running'"));
  for (const market of kolAgent.MARKETS) {
    const last = await db.queryOne("SELECT MAX(created_at) AS at FROM agent_runs WHERE trigger_type = 'scheduled' AND market = ?", [market]);
    if (kolAgent.scheduleDue({ settings, lastScheduledAt: last?.at || null, running, now })) return startRun(deps, 'scheduled', market);
  }
  return null;
}

function startScheduler(deps, { everyMs = 10 * 60 * 1000, log = console } = {}) {
  markInterrupted(deps.db).catch(() => {});
  const tick = () => scheduleTick(deps).then(r => r && log.info(`[agent] scheduled run ${r.id}`)).catch(e => log.warn('[agent] schedule tick failed:', e.message));
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = {
  getAgentSettings, saveAgentSettings, rollbackKeywordChange, agentQuotaCap, agentSteps, runRow, startRun,
  requestStop, markInterrupted, scheduleTick, startScheduler,
};
