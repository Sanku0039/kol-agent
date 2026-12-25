/**
 * ROI analysis: the funnel from a found channel to a settled deal, by
 * market and tier, by scoring version, and by search keyword, with sample
 * sizes and 95% intervals on every figure. Pure code, no model calls.
 *
 * Definitions (the "analysis basis"):
 *   - deals: stored deals that are not excluded, not estimated and have
 *     settled weeks (what the ROI page calls settled), signed at least
 *     `mature_weeks` ago (younger ones are "not mature" and left out of
 *     cost per user);
 *   - cost: prepay + counted weekly settlements, each converted to CNY at
 *     the rate in force on its own date (fx_rates); users: the deal's users
 *     brought, over the same weeks;
 *   - money is whole cents: each deal is rounded once, every total is a
 *     sum, so the reconciliation adds up exactly;
 *   - cost per user = Σ cost ÷ Σ users, never a mean of per-deal ratios;
 *     split into fee per deal and users per deal, so "chose better" (more
 *     users per deal) and "paid less" (lower fee) can be told apart;
 *   - reply rate: replies within `reply_days` of sending, over emails sent
 *     at least `reply_days` ago, all of them, whatever the source of the
 *     reply data (legacy_mailbox | synced | awaiting_sync, counted in
 *     reply_sources: reply-verification.js); alongside comes the rate on
 *     emails sent before `compare_before` (2026-10-28: replies fell after
 *     it, cause not found);
 *   - deal tier: the channel's tier when the deal was signed
 *     (tier_at_signing); channel tiers in the email funnel: the tier now.
 *
 * Rewards in layers: R0 = expected deals per 100 quota units, each new
 * channel with an email weighted by its tier's deal rate (known the same day), R1 = the reply rate, R2 = settled cost per user.
 * A layer below its sample minimum falls back to the one before it.
 * Keyword rows use R0 and R1 only: deals before the lineage date cannot be
 * traced to a keyword, so keyword-level R2 builds up from that date.
 *
 * The reconciliation table starts from the ROI page's own figures (current
 * rate, every settled deal) and steps to the analysis basis, one difference
 * at a time.
 */
const { listCandidates } = require('./channels');
const priority = require('./priority');
const { outreachEmailOf } = require('./outreach');
const { marketOf } = require('./outreach-email');
const fx = require('./fx');
const { getSetting } = require('./settings');
const { parseJson } = require('./util');
const { TARGET_CNY } = require('./deal-import');
const { wilson, bootstrapDeals, seedOf } = require('./roi-stats');
const verification = require('./reply-verification');

const DAY = 86400000;
const MARKETS = ['PK', 'IN', 'BD'];
const TIERS = ['P1', 'P2', 'P3'];
const DEFAULTS = { mature_weeks: 4, reply_days: 7, min_sent: 20, min_deals: 8, bootstrap_iterations: 2000, seed: 20261207 };

const round = (x, d = 4) => (x == null || !Number.isFinite(x) ? x : Math.round(x * 10 ** d) / 10 ** d);
const sum = (xs, f) => xs.reduce((a, x) => a + (f(x) || 0), 0);

/** Parameters: the `analysis` setting over the defaults, then explicit overrides (now, …). */
async function analysisParams(db, overrides = {}) {
  const s = (await getSetting(db, 'analysis', {})) || {};
  return cleanAnalysisParams(s, overrides);
}

function cleanAnalysisParams(s, overrides = {}) {
  const int = (v, min, max, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : d; };
  return {
    mature_weeks: int(s.mature_weeks, 1, 52, DEFAULTS.mature_weeks),
    reply_days: int(s.reply_days, 1, 60, DEFAULTS.reply_days),
    min_sent: int(s.min_sent, 1, 100000, DEFAULTS.min_sent),
    min_deals: int(s.min_deals, 1, 10000, DEFAULTS.min_deals),
    bootstrap_iterations: int(s.bootstrap_iterations, 100, 50000, DEFAULTS.bootstrap_iterations),
    seed: int(s.seed, 0, 2 ** 31 - 1, DEFAULTS.seed),
    ...overrides,
  };
}

/** Everything the analysis reads, in one pass over the database. */
async function loadData(db,{learning=false}={}) {
  const { eligibility, failedPages } = require('./eligibility');
  const gates = eligibility(db);
  const failed = failedPages(db);
  const lineage = new Map((await db.query('SELECT id, arm, found_keyword, found_at, created_at FROM channels')).rows.map(r => [r.id, r]));
  const channels = priority.rankCandidates(await listCandidates(db)).map(c => {
    const l = lineage.get(c.id) || {};
    return {
      id: c.id,
      market: marketOf(c.country) || 'unknown',
      tier: c.priority,
      tier_source: c.priority_source,
      incomplete: gates.get(c.id).incomplete,
      withheld: gates.get(c.id).risk || !!gates.get(c.id).reserve || gates.get(c.id).decision === 'reject',
      prompt_version: c.llm_status === 'done' ? c.llm_prompt_version || null : null,
      has_email: !!outreachEmailOf(c).email,
      arm: l.arm || null,
      found_keyword: l.found_keyword || null,
      found_at: l.found_at || l.created_at || null,
    };
  });
  const weeks = (await db.query('SELECT deal_id, pay_date, amount_pkr, counted FROM deal_weeks')).rows;
  const weeksByDeal = new Map();
  for (const w of weeks) {
    const list = weeksByDeal.get(w.deal_id) || [];
    list.push(w);
    weeksByDeal.set(w.deal_id, list);
  }
  const lineageSince = (await getSetting(db, 'lineage', {}))?.since || null;
  const restored = new Set((await db.query("SELECT import_id,source_row FROM deals WHERE excluded_reason GLOB 'over_cost_per_user:*'")).rows
    .map(d => d.import_id + '/' + d.source_row));
  const drops = (await db.query("SELECT id,options, created_at FROM import_batches WHERE kind = 'deals'")).rows
    .map(b => ({ id:b.id, options: parseJson(b.options, {}) || {}, created_at: b.created_at }))
    .filter(b => b.options.drop?.deals?.length)
    .map(b => ({ market: b.options.market || 'PK', currency: b.options.currency || 'PKR', rate: b.options.drop.rate, deals: b.options.drop.deals.filter(d => !restored.has(b.id + '/' + d.source_row)).map(d => ({ cost: d.cost_pkr, users: d.users })) }));
  return {
    channels,
    emails: (await db.query('SELECT channel_id, sent_at, reply_at, cooperated_at, smtp_message_id FROM emails')).rows,
    verification: await verification.loadVerification(db),
    deals: (await db.query(`SELECT id, market, currency, prepay_pkr, paid_pkr, users, estimated, excluded, excluded_reason,
      deal_date, tier_at_signing, priority_source_at_signing, channel_id,
      (SELECT cash_delta FROM placements WHERE deal_id=deals.id) cash_delta FROM deals
      ${learning ? 'WHERE NOT EXISTS(SELECT 1 FROM placements WHERE deal_id=deals.id AND recon_hold=1)' : ''}`)).rows,
    weeksByDeal,
    fx: (await db.query('SELECT id, currency, effective_date, rate FROM fx_rates')).rows,
    rates: await fx.currentRates(db),
    lineageSince,
    quota: lineageSince ? (await db.query(
      `SELECT market, keyword, run_id, SUM(units) AS units, SUM(endpoint = 'search') AS searches FROM quota_ledger
       WHERE keyword IS NOT NULL AND at >= ? GROUP BY market, keyword, run_id`, [lineageSince]
    )).rows.map(q => ({ ...q, failed: failed(q.run_id, q.keyword) })) : [],
    hits: lineageSince ? (await db.query(
      `SELECT h.channel_id, h.keyword, h.market, h.was_new FROM search_hits h JOIN searches s ON s.id = h.search_id
       WHERE h.keyword <> '' AND s.created_at >= ?`, [lineageSince]
    )).rows : [],
    drops,
  };
}

// Drop a creator's entire history in this cohort, including repeat bookings.
// Keep the same dated FX and ratio of totals as the reported acquisition cost.
function creatorSensitivity(rows) {
  const byCreator = new Map();
  let cost = 0, users = 0, unlinked = 0;
  for (const d of rows) {
    if (!d.channel_id) { unlinked++; continue; }
    const group = byCreator.get(d.channel_id) || { cost: 0, users: 0 };
    group.cost += d.dated_c;
    group.users += d.users;
    byCreator.set(d.channel_id, group);
    cost += d.dated_c;
    users += d.users;
  }
  const result = { creators: byCreator.size, unlinked, range: null, zero_users: false };
  if (unlinked || byCreator.size < 2) return result;
  let min = Infinity, max = 0;
  for (const c of byCreator.values()) {
    if (users === c.users) {
      result.zero_users = true;
      return result;
    }
    const cpa = (cost - c.cost) / (users - c.users) / 100;
    min = Math.min(min, cpa);
    max = Math.max(max, cpa);
  }
  result.range = [round(min), round(max)];
  return result;
}

/** The analysis itself: a pure function of loadData()'s output and the parameters. */
function analyze(data, params) {
  const p = { ...DEFAULTS, ...params };
  const now = new Date(p.now || Date.now()).getTime();
  const matureMs = p.mature_weeks * 7 * DAY;
  const replyMs = p.reply_days * DAY;
  const channelById = new Map(data.channels.map(c => [c.id, c]));
  const sentTo = new Set(data.emails.filter(e => e.sent_at).map(e => e.channel_id));
  const yuan = (cents) => cents / 100;

  // ---- deals in whole cents (CNY), at today's rate and at the dated rates ----
  // Each deal is rounded to the cent once; every total is a sum of whole
  // cents, so rows add up exactly.
  const deals = data.deals.map(d => {
    const cur = d.currency || 'PKR';
    const rateNow = data.rates[cur];
    const weeks = data.weeksByDeal.get(d.id) || [];
    const prepay = d.prepay_pkr || 0;
    const costLocal = prepay + (d.paid_pkr || 0);
    // The exchange-rate difference, part by part: prepay on the signing
    // date, each settled week on its own date. No rate in force on a date →
    // today's rate, and the deal is listed under data quality.
    const missing = [];
    const rateOn = (date) => {
      const row = fx.rateRowAt(data.fx, cur, date);
      if (!row) missing.push(String(date || '').slice(0, 10) || 'no date');
      return row ? row.rate : rateNow;
    };
    let dated = prepay / rateOn(d.deal_date);
    let paidLocal = 0;
    for (const w of weeks) {
      if (!w.counted) continue;
      const amt = w.amount_pkr || 0;
      paidLocal += amt;
      dated += amt / rateOn(w.pay_date || d.deal_date);
    }
    // Any part of paid_pkr not in the weeks converts at today's rate (no fx effect).
    dated += ((d.paid_pkr || 0) - paidLocal) / rateNow;
    const signed = d.deal_date ? Date.parse(`${d.deal_date}T00:00:00Z`) : null;
    const ch = d.channel_id ? channelById.get(d.channel_id) : null;
    return {
      id: d.id,
      market: MARKETS.includes(d.market) ? d.market : d.market ? 'unknown' : 'PK',
      currency: cur,
      tier: d.tier_at_signing || null,
      tier_source: d.priority_source_at_signing || null,
      prompt_version: ch?.prompt_version || null,
      channel_id: d.channel_id || null,
      emailed: !!(d.channel_id && sentTo.has(d.channel_id)),
      estimated: !!d.estimated,
      excluded: !!d.excluded,
      settled: !d.estimated && weeks.length > 0,
      dated: signed != null,
      mature: signed != null && now - signed >= matureMs,
      users: d.users || 0,
      now_c: Math.round((costLocal * 100) / rateNow)+(d.cash_delta || 0),
      dated_c: Math.round(dated * 100)+(d.cash_delta || 0),
      fx_missing: [...new Set(missing)],
    };
  });
  const counted = deals.filter(d => !d.excluded && d.settled && d.mature);

  const inMarket = (m) => (x) => m === 'all' || x.market === m;
  const inTier = (t) => (x) => t === 'all' || x.tier === t;
  const sumC = (list, f = 'dated_c') => list.reduce((a, d) => a + d[f], 0);
  const sumU = (list) => list.reduce((a, d) => a + d.users, 0);

  /**
   * Cost per user and its parts for settled, mature deals. Below
   * `min_deals` there is no interval: a handful of deals can only be
   * resampled a handful of ways, and the interval would mean nothing.
   */
  function dealStats(list, key, field = 'dated_c') {
    const cents = sumC(list, field);
    const users = sumU(list);
    const n = list.length;
    const enough = n >= p.min_deals;
    const b = enough
      ? bootstrapDeals(list.map(d => ({ cost: d[field], users: d.users })), { iterations: p.bootstrap_iterations, seed: seedOf(key, p.seed) })
      : null;
    const ci = (pair, scale = 100) => (pair ? pair.map(x => round(x / scale)) : null);
    return {
      deals: n,
      cost_cents: cents,
      cost_cny: yuan(cents),
      users,
      cost_per_user: users ? round(cents / users / 100) : null,
      fee_per_deal: n ? round(cents / n / 100, 2) : null,
      users_per_deal: n ? round(users / n, 2) : null,
      ci: enough ? 'bootstrap_95' : `insufficient_sample_n_${n}`,
      cost_per_user_ci: b ? ci(b.cost_per_user) : null,
      fee_per_deal_ci: b ? ci(b.fee_per_deal) : null,
      users_per_deal_ci: b ? ci(b.users_per_deal, 1) : null,
      at_or_below_target: list.filter(d => d.users > 0 && d[field] / d.users <= TARGET_CNY * 100).length,
    };
  }

  /** The email funnel: a deal counts only when the channel was sent this email. */
  function emailFunnel(chs) {
    const ids = new Set(chs.map(c => c.id));
    const em = data.emails.filter(e => ids.has(e.channel_id));
    const sent = em.filter(e => e.sent_at);
    const matured = sent.filter(e => now - Date.parse(e.sent_at) >= replyMs);
    const repliedIn = (e) => e.reply_at && Date.parse(e.reply_at) - Date.parse(e.sent_at) <= replyMs;
    const replied = matured.filter(repliedIn);
    // Alongside the rate on all emails: the one before the comparison date, and where the reply data comes from.
    const v = data.verification;
    const before = v ? matured.filter(e => verification.sentBefore(v, e.sent_at)) : [];
    const coop = sent.filter(e => e.cooperated_at);
    const w = (x) => ({ ...x, rate: round(x.rate), lo: round(x.lo), hi: round(x.hi) });
    return {
      found: chs.length,
      with_email: chs.filter(c => c.has_email).length,
      sent: sent.length,
      reply: w(wilson(replied.length, matured.length)),
      ...(v ? {
        reply_before: w(wilson(before.filter(repliedIn).length, before.length)),
        reply_sources: verification.countSources(v, matured.map(e => ({ ...e, market: channelById.get(e.channel_id)?.market })), p.reply_days),
      } : {}),
      cooperated: w(wilson(coop.length, sent.length)),
    };
  }

  function reward({ r0 = null, r1 = null, r2 = null }) {
    const why = [];
    if (r2) {
      if (r2.deals >= p.min_deals && r2.cost_per_user != null) {
        return { layer: 'R2', value: r2.cost_per_user, ci: r2.cost_per_user_ci, n: r2.deals, better: 'lower' };
      }
      why.push(`R2: ${r2.deals} < ${p.min_deals} settled deals`);
    }
    if (r1) {
      if (r1.n >= p.min_sent) return { layer: 'R1', value: r1.rate, ci: [r1.lo, r1.hi], n: r1.n, better: 'higher', fallback: why };
      why.push(`R1: ${r1.n} < ${p.min_sent} emails`);
    }
    if (r0 && r0.units > 0) return { layer: 'R0', value: r0.value, ci: null, n: r0.units, better: 'higher', fallback: why };
    return { layer: null, value: null, ci: null, n: 0, fallback: why };
  }

  // ---- by market × tier (markets add up to 'all': 'unknown' holds the rest) ---
  const markets = {};
  for (const m of [...MARKETS, 'unknown', 'all']) {
    const tiers = {};
    for (const t of [...TIERS, 'all']) {
      const chs = data.channels.filter(c => inMarket(m)(c) && inTier(t)(c));
      const list = deals.filter(d => !d.excluded && inMarket(m)(d) && inTier(t)(d));
      const funnel = emailFunnel(chs);
      const mature = list.filter(d => d.settled && d.mature);
      const settled = dealStats(mature, `tier:${m}:${t}`);
      tiers[t] = {
        funnel,
        deals: settled,
        creator_sensitivity: creatorSensitivity(mature),
        deals_not_mature: list.filter(d => d.settled && !d.mature).length,
        deals_not_settled: list.filter(d => !d.settled && !d.estimated).length,
        deals_estimated: list.filter(d => d.estimated).length,
        deals_tier_from_rule: list.filter(d => d.settled && d.mature && d.tier_source === 'rule').length,
        // Deals agreed with a channel that never got this email (WhatsApp,
        // a pasted list…): outside the email funnel.
        deals_without_email: list.filter(d => !d.emailed).length,
        reward: reward({ r1: funnel.reply, r2: settled }),
      };
    }

    const all = deals.filter(inMarket(m));
    const drops = data.drops.filter(b => m === 'all' || b.market === m);
    const histDrops = drops.flatMap(b => b.deals.map(d => ({ dated_c: Math.round((d.cost * 100) / (b.rate || data.rates[b.currency])), users: d.users })));
    const base = counted.filter(inMarket(m));
    const excludedNow = all.filter(d => d.excluded && d.settled && d.mature);
    const cpu = (xs) => { const u = sumU(xs); return u ? round(sumC(xs) / u / 100) : null; };

    // ---- reconciliation: every deal from the table to the analysis basis ------
    const total = (key, list, field = 'now_c') => ({ key, kind: 'total', deals: list.length, cost_cents: sumC(list, field), users: sumU(list) });
    const minus = (key, list) => ({ key, kind: 'step', deals: -list.length, cost_cents: -sumC(list, 'now_c'), users: -sumU(list) });
    const isExcluded = all.filter(d => d.excluded);
    const isEstimated = all.filter(d => !d.excluded && d.estimated);
    const notSettled = all.filter(d => !d.excluded && !d.estimated && !d.settled);
    const roiSet = all.filter(d => !d.excluded && d.settled);
    const young = roiSet.filter(d => !d.mature);
    const old = roiSet.filter(d => d.mature);
    const rows = [
      total('all_deals', all),
      minus('excluded', isExcluded),
      minus('estimated', isEstimated),
      minus('not_settled', notSettled),
      total('roi_page', roiSet),
      minus('not_mature', young),
      { key: 'dated_fx', kind: 'step', deals: 0, cost_cents: sumC(old, 'dated_c') - sumC(old, 'now_c'), users: 0 },
      total('analysis', old, 'dated_c'),
    ].map(r => ({ ...r, cost_cny: yuan(r.cost_cents), cost_per_user: r.kind === 'total' && r.users ? round(r.cost_cents / r.users / 100) : null }));
    // Each total is the previous total plus the steps since, exactly.
    let balanced = true;
    let run = null;
    for (const r of rows) {
      if (r.kind === 'total') {
        if (run && (run.deals !== r.deals || run.cost_cents !== r.cost_cents || run.users !== r.users)) balanced = false;
        run = { deals: r.deals, cost_cents: r.cost_cents, users: r.users };
      } else {
        run.deals += r.deals;
        run.cost_cents += r.cost_cents;
        run.users += r.users;
      }
    }

    const fxMissing = all.filter(d => !d.excluded && d.fx_missing.length);
    markets[m] = {
      tiers,
      data_quality: {
        deals: all.length,
        settled_mature: base.length,
        settled_not_mature: young.length,
        settled_zero_users: roiSet.filter(d => !d.users).length,
        not_settled: notSettled.length,
        estimated: isEstimated.length,
        excluded: isExcluded.length,
        excluded_history: histDrops.length,
        no_deal_date: all.filter(d => !d.excluded && !d.dated).length,
        not_linked: all.filter(d => !d.excluded && !d.channel_id).length,
        without_email: all.filter(d => !d.excluded && !d.emailed).length,
        tier_from_rule: base.filter(d => d.tier_source === 'rule').length,
        // Converted at today's rate because no rate was in force on a date.
        fx_fallback: fxMissing.length,
        fx_fallback_deals: fxMissing.map(d => ({ id: d.id, dates: d.fx_missing })),
      },
      sensitivity: {
        cost_per_user: cpu(base),
        with_excluded: cpu([...base, ...excludedNow, ...histDrops]),
        added_deals: excludedNow.length + histDrops.length,
      },
      reconciliation: { rows, balanced },
    };
  }

  // ---- by scoring version × tier ---------------------------------------------------
  const versions = [];
  const versionKeys = [...new Set([...data.channels.map(c => c.prompt_version || 'none')])].sort();
  for (const v of versionKeys) {
    for (const t of [...TIERS, 'all']) {
      const chs = data.channels.filter(c => (c.prompt_version || 'none') === v && inTier(t)(c));
      const list = counted.filter(d => (d.prompt_version || 'none') === v && inTier(t)(d));
      if (!chs.length && !list.length) continue;
      const funnel = emailFunnel(chs);
      const settled = dealStats(list, `version:${v}:${t}`);
      versions.push({ prompt_version: v, tier: t, funnel, deals: settled, reward: reward({ r1: funnel.reply, r2: settled }) });
    }
  }

  // ---- by keyword --------------------------------------------------------------
  // R0 = expected deals per 100 quota units: each new channel with an email
  // counts its tier's deal rate (from the latest snapshot when given, else
  // from this analysis), so finding P1/P2 is worth more than finding P3.
  const own = Object.fromEntries(TIERS.map(t => [t, markets.all.tiers[t].funnel.cooperated.rate || 0]));
  const tierRates = p.tier_close_rates ? { ...own, ...p.tier_close_rates } : own;
  let keywords = null;
  if (data.lineageSince) {
    const since = Date.parse(data.lineageSince);
    const legacy = {};
    for (const m of [...MARKETS, 'unknown', 'all']) {
      const chs = data.channels.filter(c => inMarket(m)(c) && (c.arm === 'legacy' || (c.found_at && Date.parse(c.found_at) < since)));
      if (!chs.length) continue;
      const ids = new Set(chs.map(c => c.id));
      legacy[m] = { funnel: emailFunnel(chs), deals: dealStats(counted.filter(d => ids.has(d.channel_id)), `legacy:${m}`) };
    }
    const groups = new Map();
    const group = (market, keyword) => {
      const key = `${market || 'unknown'}|${keyword}`;
      if (!groups.has(key)) groups.set(key, { market: market || 'unknown', keyword, any: new Set(), first: new Set() });
      return groups.get(key);
    };
    for (const h of data.hits) {
      const g = group(h.market, h.keyword);
      g.any.add(h.channel_id);
      if (h.was_new) g.first.add(h.channel_id);
    }
    const quotaOf = new Map();
    for (const q of data.quota) {
      group(q.market, q.keyword);
      const key = `${q.market || 'unknown'}|${q.keyword}`;
      const totals = quotaOf.get(key) || { units: 0, searches: 0, failed: false };
      totals.units += q.units;
      totals.searches += q.searches || 0;
      totals.failed ||= q.failed;
      quotaOf.set(key, totals);
    }
    const side = (ids, key) => {
      const chs = [...ids].map(id => channelById.get(id)).filter(Boolean);
      const funnel = emailFunnel(chs);
      return {
        channels: chs.length,
        with_email: chs.filter(c => c.has_email).length,
        p1: chs.filter(c => c.tier === 'P1').length,
        p2: chs.filter(c => c.tier === 'P2').length,
        p3: chs.filter(c => c.tier === 'P3').length,
        expected_deals: round(chs.filter(c => c.has_email && !c.incomplete && !c.withheld).reduce((a, c) => a + (tierRates[c.tier] || 0), 0)),
        funnel,
        deals: dealStats(counted.filter(d => ids.has(d.channel_id)), key),
      };
    };
    const rows = [...groups.values()].map(g => {
      const q = quotaOf.get(`${g.market}|${g.keyword}`) || { units: 0, searches: 0 };
      const first = side(g.first, `kw-first:${g.market}:${g.keyword}`);
      const any = side(g.any, `kw-any:${g.market}:${g.keyword}`);
      const unknown = q.failed || [...g.first].some(id => channelById.get(id)?.incomplete);
      const r0 = { units: q.units, expected_deals: first.expected_deals, value: !unknown && q.units ? round((first.expected_deals * 100) / q.units) : null };
      return { market: g.market, keyword: g.keyword, quota_units: q.units, searches: q.searches, first_found: first, any_hit: any, r0, reward: reward({ r0: unknown ? null : r0, r1: first.funnel.reply }) };
    }).sort((a, b) => a.market.localeCompare(b.market) || b.quota_units - a.quota_units);
    keywords = { since: data.lineageSince, legacy, rows };
  }

  return {
    generated_at: new Date(now).toISOString(),
    params: p,
    target_cny: TARGET_CNY,
    lineage_since: data.lineageSince,
    tier_close_rates: { rates: tierRates, source: p.tier_close_rates ? 'given' : 'this_analysis' },
    notes: [
      'keyword_r2_from_lineage_date',
      'deal_tier_is_tier_at_signing',
      'history_scoring_input_may_have_been_refreshed',
      'fx_history_uses_rate_at_migration',
      'money_in_whole_cents',
      ...(data.verification ? ['history_replies_from_legacy_mailbox_confirmed_by_operator', 'reply_rate_drop_after_compare_before_cause_not_found'] : []),
    ],
    // Reply data provenance: the old mailbox's records, our own syncs, the comparison date.
    reply_verification: data.verification ? verification.describe(data.verification) : null,
    markets,
    versions,
    keywords,
  };
}

async function roiFeedback(db, overrides = {}) {
  const params = await analysisParams(db, overrides);
  return analyze(await loadData(db), params);
}

module.exports = { DEFAULTS, analysisParams, cleanAnalysisParams, loadData, analyze, roiFeedback };
