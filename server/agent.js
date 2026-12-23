/**
 * The KOL Agent's real steps, handed to kol-agent.js's executeRun:
 *
 *   plan     the keyword agent (keyword-agent.js), when turned on: the
 *            agent arm's searches and keyword changes
 *   search   YouTube for the market's keywords; channels seen before are
 *            skipped, every new one is stored. The run works on at most
 *            `max_new` of them, the market's queue first (pickForRun); the
 *            rest wait in the queue for later runs. With the keyword
 *            agent on, this is the fixed arm (half the search budget, the
 *            fixed list from a start that rotates by run), merged with
 *            what the agent arm found
 *   contacts About text + recent uploads → email / WhatsApp / Telegram
 *   score    LLM fit review → P1 / P2 / P3
 *   draft    AI first email for every new channel with an email
 *   send     what got queued, or why it is waiting
 *
 * Every search of a run goes through the keyword's result pages: it fetches
 * the page its cursor points at (search-cursors.js), and the cursor moves on
 * in the transaction that stores that page's hits.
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
const kwAgent = require('./keyword-agent');
const { trialChannelIds } = require('./adjacent');
const cursors = require('./search-cursors');
const crypto = require('crypto');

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
  for (const k of ['market', 'max_new', 'schedule_enabled', 'schedule_hour_utc', 'daily_quota_cap', 'run_quota_budget', 'keyword_agent_enabled', 'saturation_cooldown_days']) {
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

const rotate = (list, start) => (list.length ? [...list.slice(start % list.length), ...list.slice(0, start % list.length)] : []);
const byFit = (a, b) => b.rule_score - a.rule_score || b.subscribers - a.subscribers;

/**
 * A channel both arms found in the same run counts for one of them, by a
 * coin flip fixed by its id and the run: neither arm wins shared channels
 * by searching first.
 */
function sharedArm(youtubeId, runId) {
  return crypto.createHash('sha256').update(`${youtubeId}|${runId}`).digest()[0] & 1 ? 'agent' : 'fixed';
}

/**
 * What a run works on (contacts, score, draft): at most max_new channels.
 * The market's queue comes first, oldest first: channels earlier runs found
 * over their max_new. The places left go to this run's new channels, split
 * between the arms like max_new (fixed rounds up), an arm's unused places
 * going to the other. The rest stay queued, with the keyword, arm and run
 * that found them, so their R0 goes to that keyword when they are scored.
 * @param fresh  this run's new channel ids, best first: { fixed, agent } or { all }
 */
async function pickForRun(db, { runId, market, maxNew, fresh, recovering = false }) {
  const freshIds=new Set(Object.values(fresh).flat());
  const old = (await ch.queuedChannels(db, { market, exceptRun: recovering ? null : runId, limit: maxNew }))
    .filter(row=>!freshIds.has(row.id));
  const left = Math.max(0, maxNew - old.length);
  const take = {};
  if (fresh.all) take.all = fresh.all.slice(0, left);
  else {
    // The agent's half (rounded down), unless it has fewer; fixed takes the
    // rest it can use, and the agent any places fixed left over.
    const a0 = Math.min(left - Math.ceil(left / 2), fresh.agent.length);
    const f = Math.min(fresh.fixed.length, left - a0);
    const a = Math.min(fresh.agent.length, left - f);
    take.fixed = fresh.fixed.slice(0, f);
    take.agent = fresh.agent.slice(0, a);
  }
  const ids = [...old.map(r => r.id), ...Object.values(take).flat()];
  await ch.takeChannels(db, ids, runId);
  const count = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.length]));
  const fromQueue = {};
  for (const r of old) fromQueue[r.arm] = (fromQueue[r.arm] || 0) + 1;
  return {
    ids,
    from_queue: old.length,
    from_queue_by_arm: fromQueue,
    processed_new: count(take),
    queued_now: Object.fromEntries(Object.keys(fresh).map(k => [k, fresh[k].length - take[k].length])),
    queue_left: (await db.queryOne(
      'SELECT COUNT(*) AS n FROM channels WHERE queued_at IS NOT NULL AND found_run_id IN (SELECT id FROM agent_runs WHERE market = ?)', [market]
    )).n,
  };
}

/**
 * @param settings  { market, keywords: [{ keyword, arm }], max_new }
 */
function agentSteps(deps, settings, runId) {
  const { db, youtube, llm, quota } = deps;
  const words = settings.keywords.map(k => k.keyword);
  const armOf = new Map(settings.keywords.map(k => [k.keyword, k.arm]));
  const runUsed = () => (quota.runUsed ? quota.runUsed(runId) : quota.status().used);

  // Keyword agent off: every keyword of both lists, as one search.
  async function searchAll(searchId) {
    const res = await searchChannels(youtube, { keywords: words, markets: [settings.market], minSubscribers: 1000, strictCountry: true, cursors: cursors.forSearch(db) });
    // The hits and the cursors' moves: stored together or not at all.
    const saved = await db.transaction(async (tx) => {
      const r = await ch.upsertChannels(tx, {
        searchId, runId, channels: [...res.channels].sort(byFit), queue: true, armOf: (k) => armOf.get(k) || 'fixed',
      });
      await cursors.advance(tx, res.pages, runId);
      return r;
    });
    const picked = await pickForRun(db, { runId, market: settings.market, maxNew: settings.max_new, fresh: { all: saved.inserted },recovering:settings.recovering });
    return { found: res.channels.length, saved, picked, dropped: res.dropped_outside_market, errors: res.errors, stopped: res.stopped, keywords: words };
  }

  // Keyword agent on: the fixed arm searches here, within its half of the
  // budget (from the ledger), then both arms' channels are saved (all of
  // them) and the run picks what it works on: the queue first, then each
  // arm's half of what is left of max_new.
  async function searchArms(searchId, ab) {
    const fixedList = settings.keywords.filter(k => k.arm === 'fixed').map(k => k.keyword);
    const prior = (await db.queryOne('SELECT COUNT(*) AS n FROM agent_runs WHERE market = ? AND id != ? AND created_at <= (SELECT created_at FROM agent_runs WHERE id = ?)',
      [settings.market, runId, runId])).n;
    const order = settings.selection ? fixedList : rotate(fixedList, prior);
    const fixed = new Map();
    const searched = [];
    const errors = [];
    const moves = [];
    let units = 0;
    let dropped = 0;
    let stop = null;
    for (const k of order) {
      if (units + kwAgent.LIMITS.search_estimate > ab.budget.fixed.units) { stop = 'arm_budget'; break; }
      if (!quota.canCall('search', 1).allowed) { stop = 'quota_exhausted'; break; }
      const before = runUsed();
      const res = await searchChannels(youtube, { keywords: [k], markets: [settings.market], minSubscribers: 1000, strictCountry: true, cursors: cursors.forSearch(db) });
      units += runUsed() - before;
      searched.push(k);
      moves.push(...res.pages);
      dropped += res.dropped_outside_market;
      errors.push(...res.errors);
      for (const c of res.channels) {
        const prev = fixed.get(c.youtube_id);
        if (prev) prev.hits.push(...c.hits);
        else fixed.set(c.youtube_id, c);
      }
      if (res.stopped === 'quota') { stop = 'quota_exhausted'; break; }
    }
    const agent = new Map(ab.agent.results.map(c => [c.youtube_id, c]));
    const arms = { fixed: [], agent: [] };
    let shared = 0;
    const sharedIds = [];
    for (const id of new Set([...fixed.keys(), ...agent.keys()])) {
      const f = fixed.get(id);
      const a = agent.get(id);
      if (f && a) {
        shared++;
        sharedIds.push(id);
        const arm = sharedArm(id, runId);
        const [win, other] = arm === 'agent' ? [a, f] : [f, a];
        arms[arm].push({ ...win, hits: [...win.hits, ...other.hits] });
      } else if (f) arms.fixed.push(f);
      else arms.agent.push(a);
    }
    const agentWords = ab.agent.searched.map(x => x.keyword);
    const armOfRun = new Map([...searched.map(k => [k, 'fixed']), ...agentWords.map(k => [k, 'agent'])]);
    const save = (arm) => ch.upsertChannels(db, {
      searchId, runId, channels: arms[arm].sort(byFit), queue: true, armOf: (k) => armOfRun.get(k) || arm,
    });
    // Channels both arms found: which were known already, where the new ones
    // went by the coin flip, and how many of those wait in the queue.
    const knownBefore = new Set(sharedIds.filter(id => db.raw.prepare('SELECT 1 FROM channels WHERE youtube_id = ?').get(id)));
    // Both arms' hits and every searched keyword's cursor move: one
    // transaction, so a page is never skipped because its hits were lost.
    const { savedAgent, savedFixed } = await db.transaction(async (tx) => {
      const a = await save('agent');
      const f = await save('fixed');
      await cursors.advance(tx, [...moves, ...(ab.agent.cursor_moves || [])], runId);
      return { savedAgent: a, savedFixed: f };
    });
    const picked = await pickForRun(db, {
      runId, market: settings.market, maxNew: ab.budget.fixed.max_new + ab.budget.agent.max_new,
      fresh: { fixed: savedFixed.inserted, agent: savedAgent.inserted },
      recovering:settings.recovering,
    });
    const sharedNew = { fixed: 0, agent: 0 };
    let sharedQueued = 0;
    for (const id of sharedIds) {
      if (knownBefore.has(id)) continue;
      const row = db.raw.prepare('SELECT arm, queued_at FROM channels WHERE youtube_id = ? AND found_run_id = ?').get(id, runId);
      if (row) sharedNew[row.arm] = (sharedNew[row.arm] || 0) + 1;
      if (row?.queued_at) sharedQueued++;
    }
    const sharedDetail = {
      seen_before: knownBefore.size,
      new_fixed: sharedNew.fixed,
      new_agent: sharedNew.agent,
      queued: sharedQueued,
    };
    const agentUnits = ab.agent.searched.reduce((x, y) => x + y.units, 0);
    return {
      found: arms.fixed.length + arms.agent.length,
      saved: {
        inserted: [...savedFixed.inserted, ...savedAgent.inserted],
        seen: [...savedFixed.seen, ...savedAgent.seen],
      },
      picked,
      dropped,
      errors,
      stopped: stop === 'quota_exhausted' ? 'quota' : null,
      keywords: [...searched, ...agentWords],
      units: units + agentUnits,
      arms: {
        fixed: {
          keywords: searched, start: !settings.selection && fixedList.length ? prior % fixedList.length : 0, units, budget: ab.budget.fixed.units, stop,
          pages: Object.fromEntries(moves.map(m => [m.keyword, m.page])),
          channels: arms.fixed.length, new: savedFixed.inserted.length, processed: picked.processed_new.fixed, queued: picked.queued_now.fixed,
          max_new: ab.budget.fixed.max_new,
        },
        agent: {
          keywords: agentWords, units: agentUnits, budget: ab.budget.agent.units,
          channels: arms.agent.length, new: savedAgent.inserted.length, processed: picked.processed_new.agent, queued: picked.queued_now.agent,
          max_new: ab.budget.agent.max_new,
        },
        shared,
        shared_detail: sharedDetail,
      },
    };
  }

  return {
    async plan() {
      const all = await getAgentSettings(db);
      if (!all.keyword_agent_enabled) return { status: 'skipped', detail: { enabled: false } };
      if (!youtube.isConfigured()) throw new Error('YOUTUBE_API_KEY not configured');
      if (!llm.isConfigured()) throw new Error('No LLM configured (OPENAI_API_KEY)');
      const budget = kwAgent.splitBudget({ runBudget: all.run_quota_budget, remaining: quota.status().remaining, maxNew: settings.max_new });
      const r = await kwAgent.runKeywordAgent(deps, {
        runId, market: settings.market, budget: budget.agent, tryAdjacent: settings.tryAdjacent,
        fixedForRun:settings.selection?.words,
        getSettings: () => getAgentSettings(db),
        saveSettings: (patch, opts) => saveAgentSettings(db, patch, opts),
      });
      const { results, cursor_moves, ...rest } = r;
      return {
        count: r.searched.length,
        detail: { enabled: true, budget, ...rest },
        pass: { ab: { budget, agent: { searched: r.searched, results, cursor_moves } } },
      };
    },

    async search(ctx) {
      if (!youtube.isConfigured()) throw new Error('YOUTUBE_API_KEY not configured');
      const before = quota.status().used;
      const searchId = await ch.createSearch(db, { source: 'agent', runId, markets: [settings.market], keywords: words });
      await db.exec('UPDATE agent_runs SET search_id=? WHERE id=?',[searchId,runId]);
      const res = ctx.ab ? await searchArms(searchId, ctx.ab) : await searchAll(searchId);
      const saved = res.saved;
      const picked = res.picked;
      const used = ctx.ab ? res.units : quota.status().used - before;
      await ch.finishSearch(db, searchId, {
        status: res.stopped === 'quota' ? 'partial' : 'complete', found: res.found, newChannels: saved.inserted.length,
        dropped: res.dropped, quotaUsed: used, error: res.errors.join('; ').slice(0, 500) || null,
      });
      if (ctx.ab) {
        await db.exec('UPDATE searches SET keywords = ? WHERE id = ?', [JSON.stringify(res.keywords), searchId]);
        await db.exec('UPDATE agent_runs SET keywords = ? WHERE id = ?', [JSON.stringify(res.keywords), runId]);
      }
      await db.exec('UPDATE agent_runs SET search_id = ? WHERE id = ?', [searchId, runId]);
      const queuedNow = Object.values(picked.queued_now).reduce((a, n) => a + n, 0);
      const detail = {
        found: res.found,
        duplicates: saved.seen.length,
        new: saved.inserted.length,
        // what this run works on: from the queue, then its own new channels
        processed: picked.ids.length,
        from_queue: picked.from_queue,
        queued: queuedNow,
        queue_left: picked.queue_left,
        quota_used: used,
        ...(res.arms ? { arms: res.arms } : {}),
        ...(res.stopped === 'quota' ? { quota_exhausted: true } : {}),
      };
      // The day's quota is used up: stop here, as a finished run with its
      // own status, not an error (nothing is wrong, tomorrow it goes on).
      if (res.stopped === 'quota' && !picked.ids.length) {
        return { count: 0, detail, stop: true, status: 'stopped', runStatus: 'quota_exhausted' };
      }
      if (!res.found && res.errors.length && !picked.ids.length) throw new Error(res.errors[0]);
      if (!picked.ids.length) return { count: 0, detail, stop: true };
      return { count: picked.ids.length, detail, pass: { channelIds: picked.ids } };
    },

    async contacts(ctx) {
      const rows = await ch.candidatesByIds(db, ctx.channelIds);
      const before = quota.status().used;
      const { evidence } = await deps.enrich(rows);
      const after = await ch.candidatesByIds(db, ctx.channelIds);
      const withEmail = after.filter(r => evidence[r.id] && out.outreachEmailOf(r).email).length;
      const missing = rows.filter(r => !evidence[r.id]).length;
      const any = after.filter(r => evidence[r.id] && r.primary_channel && r.primary_channel !== 'none').length;
      return {
        count: withEmail,
        detail: { checked: rows.length - missing, missing, with_email: withEmail, other_only: any - withEmail, none: rows.length - missing - any, quota_used: quota.status().used - before },
        pass: { evidence },
      };
    },

    async score(ctx) {
      if (!llm.isConfigured()) throw new Error('No LLM configured (OPENAI_API_KEY)');
      // The model can't be used (no balance, or this month's cap reached):
      // stop here, before any tier is set. The run's channels go back on the
      // queue unscored; nothing falls back to the rule score's tier (it runs
      // high, and P1 carries the higher fee).
      const unavailable = async (why, extra = {}) => {
        const requeued = await ch.requeueChannels(db, ctx.channelIds);
        require('./policy-notices').notify(db, settings.market, 'critical',
          '模型余额或调用预算不足，当前评分任务已停止。请检查账户和预算。', 'llm-' + runId);
        return {
          count: extra.reviewed || 0,
          detail: { llm_unavailable: why, requeued, ...extra },
          stop: true, status: 'stopped', runStatus: 'llm_unavailable',
        };
      };
      if (llm.monthlyCap > 0) {
        const spent = await llm.monthSpend();
        if (spent >= llm.monthlyCap) return unavailable({ code: 'LLM_BUDGET_EXHAUSTED', message: `Monthly LLM spending cap reached: $${spent.toFixed(2)} of $${Number(llm.monthlyCap).toFixed(2)}` });
      }
      const rows = await ch.candidatesByIds(db, ctx.channelIds);
      const completed = ctx.resuming ? new Set(db.raw.prepare(`SELECT s.channel_id FROM scores s
        LEFT JOIN creator_evidence e ON e.channel_id=s.channel_id
        WHERE s.status='done' AND s.scored_at>=? AND (e.checked_at IS NULL OR s.scored_at>=e.checked_at)`)
        .all(ctx.scoreSince || nowIso()).map(row=>row.channel_id)) : new Set();
      const remaining=rows.filter(row=>!completed.has(row.id));
      const r = await deps.reviewChannels(remaining, { evidence: ctx.evidence });
      if (r.unavailable) return unavailable(r.unavailable, { reviewed: r.reviewed, not_scored: r.not_scored.length });
      const after = await ch.candidatesByIds(db, ctx.channelIds);
      const tiers = priority.summarizePriorities(priority.rankCandidates(after));
      const gates = require('./eligibility').eligibility(db, ctx.channelIds);
      const retry = after.filter(c => gates.get(c.id).incomplete && gates.get(c.id).attempts < 3);
      if (retry.length) await ch.requeueChannels(db, retry.map(c => c.id));
      return {
        count: r.reviewed+rows.length-remaining.length,
        detail: {
          ...tiers, requeued: retry.length, errors: r.errors, cost_usd: r.cost_usd ?? (r.model ? llm.costUsd(r.model, r.input_tokens, r.output_tokens) : 0),
          input_tokens: r.input_tokens || 0, cache_hit_tokens: r.cache_hit_tokens || 0,
        },
      };
    },

    async draft(ctx) {
      // Sending paused for this market: drafts would only pile up, so no LLM spend on them.
      if (!(await out.getOutreachSettings(db)).send_markets.includes(settings.market)) {
        return { count: 0, status: 'skipped', detail: { drafted: 0, reason: 'market_paused' } };
      }
      // Unknown country = not one of our markets: no email, no LLM spend.
      const withEmail = (await ch.candidatesByIds(db, ctx.channelIds)).filter(r => out.outreachEmailOf(r).email);
      // Only channels with an AI score: a tier from the rule score alone runs
      // high (and P1 carries the higher fee), so unscored ones wait.
      const scored = (r) => r.llm_status === 'done' && r.llm_score != null;
      // An address already emailed is never emailed again: no draft for it either.
      const sentTo = await out.sentAddresses(db);
      const emailedBefore = (r) => sentTo.has(String(out.outreachEmailOf(r).email || '').trim().toLowerCase());
      const review = trialChannelIds(db, ctx.channelIds);
      const gates = require('./eligibility').eligibility(db, ctx.channelIds);
      const rows = withEmail.filter(r => !gates.get(r.id).block &&
        (!r.email_id || (ctx.resuming && r.email_status==='draft' && r.draft_status!=='done' && !r.draft_approved_at)) &&
        marketOf(r.country) && scored(r) && !emailedBefore(r));
      // Channels with an email that get no draft, and why.
      const notDrafted = {
        adjacent_review: withEmail.filter(r => review.has(r.id) && gates.get(r.id).block).length,
        held_for_review: withEmail.filter(r => !review.has(r.id) && scored(r) && gates.get(r.id).block).length,
        unknown_country: withEmail.filter(r => !r.email_id && !marketOf(r.country)).length,
        already_has_email: withEmail.filter(r => r.email_id).length,
        not_scored: withEmail.filter(r => !r.email_id && marketOf(r.country) && !scored(r)).length,
        already_emailed: withEmail.filter(r => !r.email_id && marketOf(r.country) && scored(r) && emailedBefore(r)).length,
      };
      if (!rows.length) return { count: 0, detail: { drafted: 0, reason: 'no_email', with_email: withEmail.length, not_drafted: notDrafted }, stop: !ctx.resuming };
      const d = await out.draftOutreach(deps, rows);
      return {
        count: d.drafted,
        detail: {
          drafted: d.drafted, flagged: d.flagged, errors: d.errors, scheduled: d.scheduled, with_email: withEmail.length, not_drafted: notDrafted,
          cost_usd: d.cost_usd ?? (d.model ? llm.costUsd(d.model, d.input_tokens, d.output_tokens) : 0),
          input_tokens: d.input_tokens || 0, cache_hit_tokens: d.cache_hit_tokens || 0,
        },
      };
    },

    async send(ctx) {
      const settingsOut = await out.getOutreachSettings(db);
      if (ctx.resuming && settingsOut.auto_send_by_market[settings.market]) {
        const ready=(await ch.candidatesByIds(db,ctx.channelIds)).filter(row=>row.email_status==='draft');
        await out.scheduleOutreach(deps,ready.map(row=>row.email_id));
      }
      const sender = (await out.marketSenders(deps, settingsOut)).markets[settings.market] || { configured: false };
      const rows = (await ch.candidatesByIds(db, ctx.channelIds)).filter(r => r.email_id);
      const queued = rows.filter(r => ['scheduled', 'sending', 'sent'].includes(r.email_status)).length;
      const waiting = rows.filter(r => r.email_status === 'draft').length;
      const reason = !sender.configured ? 'no_sender'
        : !settingsOut.send_markets.includes(settings.market) ? 'market_paused'
          : !settingsOut.auto_send_by_market[settings.market] || settingsOut.require_review_by_market[settings.market] ? 'needs_confirmation'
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
  can_resume: !!r.checkpoint && ['error','llm_unavailable','quota_exhausted'].includes(r.status),
  recovery: parseJson(r.recovery),
} : null);

/**
 * Start a run in the background. Only one at a time.
 * @param market  defaults to the market chosen in the settings
 * @returns {Promise<{ id, done: Promise }>}
 */
async function startRun(deps, trigger = 'manual', market = null, { tryAdjacent = false } = {}) {
  const { db } = deps;
  const all = await getAgentSettings(db);
  if (market && !kolAgent.MARKETS.includes(market)) throw fail('BAD_MARKET', 'Unknown market');
  const m = market || all.market;
  if (await db.queryOne("SELECT id FROM agent_runs WHERE status='running' AND (market=? OR market IS NULL)",[m]))
    throw fail('AGENT_RUNNING','An agent run for this market is already going',409);
  if (tryAdjacent && !all.keyword_agent_enabled) throw fail('AGENT_DISABLED', 'Enable the keyword agent to try another audience');
  const settings = { market: m, keywords: kolAgent.runKeywords(all, m), max_new: all.max_new, tryAdjacent };
  settings.selection = require('./track-strategy').keywords(db,m,all);
  if (settings.selection) {
    const {words} = settings.selection;
    settings.keywords = words.map(keyword => ({keyword,arm:'fixed'}))
      .concat(settings.keywords.filter(k => k.arm === 'agent' && !words.includes(k.keyword)));
  }
  const id = newId();
  try { await db.exec(
    `INSERT INTO agent_runs (id, status, trigger_type, market, keywords, max_new, steps, created_at)
     VALUES (?, 'running', ?, ?, ?, ?, ?, ?)`,
    [id, trigger, m, JSON.stringify(settings.keywords.map(k => k.keyword)), settings.max_new, JSON.stringify(kolAgent.newStepLog()), nowIso()]
  ); } catch(error) {
    if(error.message.includes('agent_runs.market'))throw fail('AGENT_RUNNING','An agent run for this market is already going',409);
    throw error;
  }
  await db.exec('UPDATE agent_runs SET checkpoint=? WHERE id=?',[JSON.stringify({settings,ctx:{}}),id]);
  return launchRun(deps,settings,id);
}

function launchRun(deps,settings,id,ctx={},previous=null) {
  const {db,tasks,quota}=deps;
  const m=settings.market;
  // Every YouTube call of the run is booked under it and its market.
  const tagged = fn => {
    const model=()=>deps.llm.tagged ? deps.llm.tagged({runId:id,market:m},fn) : fn();
    return quota?.tagged ? quota.tagged({runId:id,market:m},model) : model();
  };
  const done = tasks.run(`agent run ${id}`, () => tagged(async () => {
    try {
      if (previous) {
        const recovery=await require('./run-recovery').checkSent(deps);
        await db.exec('UPDATE agent_runs SET recovery=? WHERE id=?',[JSON.stringify({...recovery,state:'checked'}),id]);
      }
      const handlers=agentSteps(deps,settings,id);
      const stages=Object.fromEntries(Object.entries(handlers).map(([key,handler])=>[key,
        context=>deps.stageQueue ? deps.stageQueue.run(id,m,key,()=>handler(context)) : handler(context)]));
      await kolAgent.executeRun({
        steps: stages,
        ctx,
        previous,
        shouldStop: async () => !!(await db.queryOne('SELECT stop_requested FROM agent_runs WHERE id = ?', [id]))?.stop_requested,
        save: async (log,context) => {
          await db.exec(
            'UPDATE agent_runs SET status=?,steps=?,error=?,finished_at=?,checkpoint=? WHERE id=?',
            [log.status, JSON.stringify(log.steps), log.error, log.status !== 'running' ? nowIso() : null,
              JSON.stringify({settings,ctx:context}),id]
          );
        },
      });
      require('./creator-reserve').requestChecks(db, m);
      if (settings.selection) await require('./track-strategy').finish(db,id,settings.selection);
    } catch (e) {
      await db.exec("UPDATE agent_runs SET status = 'error', error = ?, finished_at = ? WHERE id = ?", [String(e.message).slice(0, 500), nowIso(), id]);
    }
  }));
  return { id, done };
}

async function resumeRun(deps,id) {
  const {db}=deps;
  let snapshot,steps;
  await db.transaction(async tx=>{
    const row=await tx.queryOne('SELECT * FROM agent_runs WHERE id=?',[id]);
    if (!runRow(row)?.can_resume) throw fail('NO_CHECKPOINT','No recoverable checkpoint for this run',409);
    if (await tx.queryOne("SELECT 1 FROM agent_runs WHERE status='running' AND market=?",[row.market]))
      throw fail('AGENT_RUNNING','An agent run is already going',409);
    snapshot=parseJson(row.checkpoint);
    steps=parseJson(row.steps);
    if (!snapshot?.settings || !snapshot.ctx || !Array.isArray(steps))
      throw fail('CHECKPOINT','Saved progress could not be read',409);
    if (snapshot.ctx.channelIds?.length) {
      const found=await ch.candidatesByIds(tx,snapshot.ctx.channelIds);
      if (found.length!==snapshot.ctx.channelIds.length) throw fail('CHECKPOINT','Saved channels are missing',409);
      const owned=tx.raw.prepare('SELECT processed_run_id FROM channels WHERE id=?');
      if (found.some(channel=>{
        const owner=owned.get(channel.id).processed_run_id;
        return owner && owner!==id;
      })) throw fail('CHECKPOINT','Some saved channels now belong to another run',409);
      const contacts=steps.find(step=>step.key==='contacts');
      const evidence=tx.raw.prepare('SELECT state,checked_at FROM creator_evidence WHERE channel_id=?');
      if (contacts?.status==='done' && found.some(channel=>{
        if (!channel.youtube_id) return false;
        const saved=evidence.get(channel.id);
        return !snapshot.ctx.evidence?.[channel.id] || saved?.state!=='ready' ||
          Date.parse(saved.checked_at)>Date.parse(contacts.finished_at);
      })) contacts.status='pending';
    }
    const search=await tx.queryOne('SELECT * FROM searches WHERE id=?',[row.search_id || '']);
    if (search && ['complete','partial'].includes(search.status) &&
        steps.find(step=>step.key==='search')?.status!=='done') {
      const selected=(await tx.query('SELECT id FROM channels WHERE processed_run_id=?',[id])).rows.map(channel=>channel.id);
      if (selected.length) {
        snapshot.ctx.channelIds=selected;
        Object.assign(steps.find(step=>step.key==='search'),{status:'done',count:selected.length,error:null});
      }
    }
    snapshot.ctx.resuming=true;
    snapshot.ctx.scoreSince=snapshot.ctx.scoreSince || steps.find(step=>step.key==='score')?.started_at || nowIso();
    snapshot.settings.recovering=true;
    const first=steps.findIndex(step=>!['done','skipped'].includes(step.status));
    if(first>=0) {
      for(const step of steps.slice(first)) {
        const job=tx.raw.prepare('SELECT status,lease_until,result FROM stage_jobs WHERE id=?').get(id+':'+step.key);
        if(job?.status==='running' && job.lease_until>nowIso())
          throw fail('AGENT_RUNNING','A worker still owns this stage',409);
        if(job?.status==='running') tx.raw.prepare("UPDATE stage_jobs SET status='error',lease_until=NULL WHERE id=?")
          .run(id+':'+step.key);
        if(job?.status==='done' && parseJson(job.result)?.stop) tx.raw.prepare("UPDATE stage_jobs SET status='error',result=NULL WHERE id=?")
          .run(id+':'+step.key);
        if(step.key==='contacts' && step.status==='pending') tx.raw.prepare("UPDATE stage_jobs SET status='error',result=NULL WHERE run_id=? AND stage IN ('contacts','score','draft','send')")
          .run(id);
      }
    }
    await tx.exec("UPDATE agent_runs SET status='running',stop_requested=0,error=NULL,finished_at=NULL,recovery=? WHERE id=?",
      [JSON.stringify({state:'checking',at:nowIso()}),id]);
  });
  return launchRun(deps,snapshot.settings,id,snapshot.ctx,steps);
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
 * across ticks. A manual run of a market that finished today counts as
 * that day's run: the schedule does not run the market again the same day.
 */
async function scheduleTick(deps, now = new Date()) {
  const { db } = deps;
  const settings = await getAgentSettings(db);
  if (!settings.schedule_enabled) return null;
  for (const market of kolAgent.MARKETS) {
    const running=!!(await db.queryOne("SELECT id FROM agent_runs WHERE status='running' AND market=?",[market]));
    const last = await db.queryOne(
      `SELECT MAX(created_at) AS at FROM agent_runs
       WHERE market = ? AND substr(created_at, 1, 10) = ? AND (trigger_type = 'scheduled' OR status = 'done')`,
      [market, now.toISOString().slice(0, 10)]);
    if (kolAgent.scheduleDue({ settings, lastScheduledAt: last?.at || null, running, now })) return startRun(deps, 'scheduled', market);
  }
  return null;
}

function startScheduler(deps, { everyMs = 10 * 60 * 1000, log = console } = {}) {
  markInterrupted(deps.db).then(async()=>{
    await deps.db.exec("UPDATE emails SET status='needs_check' WHERE status='sending'");
    await deps.db.exec(`UPDATE stage_jobs SET status='error',lease_until=NULL,error='Worker interrupted'
      WHERE status='running' AND run_id IN (SELECT id FROM agent_runs WHERE status='error'
      AND error='Interrupted by a server restart')`);
    const rows=(await deps.db.query(`SELECT id FROM agent_runs WHERE status='error'
      AND error='Interrupted by a server restart' AND checkpoint IS NOT NULL ORDER BY created_at`)).rows;
    for(const row of rows) await resumeRun(deps,row.id);
  }).catch(error=>log.warn('[agent] startup recovery failed:',error.message));
  const tick = () => scheduleTick(deps).then(r => r && log.info(`[agent] scheduled run ${r.id}`)).catch(e => log.warn('[agent] schedule tick failed:', e.message));
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = {
  sharedArm, pickForRun, getAgentSettings, saveAgentSettings, rollbackKeywordChange, agentQuotaCap, agentSteps, runRow, startRun,
  requestStop, markInterrupted, resumeRun, scheduleTick, startScheduler,
};
