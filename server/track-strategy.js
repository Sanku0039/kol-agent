// Per-market search tracks are hypotheses identified by the first discovery
// keyword. They never assert the actual category of a creator's content.
const { parseJson, nowIso, fail, newId } = require('./util');
const { cleanAgentSettings } = require('./kol-agent');
const { TOPICS } = require('./adjacent');
const { notify } = require('./policy-notices');
const policy = require('./cost-policy');
const rank = require('./ranking');

const defaults = { runs: 3, terms: 3, hits: 20, low: 1, high: 20, qualified: 1, perBand: 2, pilotPercent: 5, cooldown: 30 };
const key = k => String(k || '').trim().toLowerCase().replace(/\s+/g, ' ');
const read = (db, market, goal) => parseJson(db.raw.prepare('SELECT plan FROM track_plans WHERE market=? AND goal=?').get(market,goal)?.plan);
const currentGoal = (db, market) => parseJson(db.raw.prepare('SELECT value FROM settings WHERE key=?').get('goal_' + market)?.value, 'growth');

function catalog(db, market) {
  const settings = cleanAgentSettings(parseJson(db.raw.prepare("SELECT value FROM settings WHERE key='agent'").get()?.value, {}));
  const local = {
    PK: ['mobile gaming Pakistan','Android tutorial Pakistan','study tips Pakistan'],
    IN: ['mobile gaming India','Android tutorial Hindi','study tips India'],
    BD: ['mobile gaming Bangla','Android tutorial Bangla','study tips Bangla'],
  };
  return [{ id: 'core', terms: settings.markets[market].fixed, manual: false },
    ...TOPICS.map((t,i) => ({id:t.id, terms:[t[market], local[market][i], ['casual games ','mobile tips ','student tools '][i]+({PK:'Urdu',IN:'Hindi',BD:'Bangla'})[market]], manual:false}))];
}

function log(db, p, kind, details, run = null) {
  db.raw.prepare('INSERT INTO track_events(market,goal,at,kind,details,run_id) VALUES(?,?,?,?,?,?)')
    .run(p.market,p.goal,nowIso(),kind,JSON.stringify(details),run);
}
function save(db, p) {
  db.raw.prepare('INSERT INTO track_plans VALUES(?,?,?) ON CONFLICT(market,goal) DO UPDATE SET plan=excluded.plan')
    .run(p.market,p.goal,JSON.stringify(p));
}

function configure(db, market, goal, body) {
  const old = read(db,market,goal);
  if (!policy.budget(db,market,goal)) throw fail('LIMITS','Configure monthly budget and cost limits first');
  if ((body.revision || null) !== (old?.revision || null)) throw fail('STALE','Refresh strategy settings');
  const options = {};
  const max = {runs:12,terms:20,hits:5000,low:10,high:100,qualified:10,perBand:10,pilotPercent:10,cooldown:365};
  for (const [k, value] of Object.entries(defaults)) {
    const n = body.options?.[k] ?? old?.options[k] ?? value;
    if (!Number.isSafeInteger(n) || n < (['runs','terms'].includes(k) ? 2 : ['low','qualified'].includes(k) ? 0 : 1) || n > max[k])
      throw fail('OPTIONS','Invalid threshold: '+k);
    options[k] = n;
  }
  if (options.low >= options.high) throw fail('OPTIONS','Separate low and high yield thresholds');
  const tracks = body.tracks ?? old?.tracks ?? catalog(db,market);
  if (!Array.isArray(tracks) || tracks.length < 2 || tracks.length > 12) throw fail('TRACKS','Choose 2–12 tracks');
  const seen = new Set(), names = new Set();
  const cleaned = tracks.map(t => {
    if (!t || typeof t.id !== 'string' || !/^[a-z][a-z0-9_-]{1,23}$/.test(t.id) || ['constructor','prototype','other'].includes(t.id) ||
        names.has(t.id) || !Array.isArray(t.terms) || !t.terms.length || t.terms.length > 20) throw fail('TRACKS','Invalid track or keyword list');
    names.add(t.id);
    const terms = t.terms.map(s => {
      const v = require('./keyword-agent').validateKeyword(s,market);
      if (!v.ok || seen.has(key(s))) throw fail('KEYWORDS','Use distinct local search terms: ' + String(s).slice(0,60));
      seen.add(key(s));
      return v.keyword;
    });
    return {id:t.id,terms,manual:t.manual === true};
  });
  const main = old?.main || body.main || 'core';
  if (!names.has(main) || old?.tracks.some(t => !names.has(t.id))) throw fail('TRACKS','Retain existing track IDs');
  const profile = body.profile ?? old?.profile ?? '';
  if (typeof profile !== 'string' || profile.length > 1500) throw fail('PROFILE','Limit local evidence to 1500 characters');
  const p = { ...old, market,goal,main,tracks:cleaned,profile,options,revision:newId(),
    epoch:newId(), streak:[], recent:[], history:old?.history || {}, models:old?.models || {} };
  save(db,p);
  log(db,p,'configured',{main,options,tracks:cleaned});
  notify(db,market,'medium',goal+' · 赛道预算与搜索策略已更新');
}

function index(p) {
  return new Map(p.tracks.flatMap(t => t.terms.map(k => [key(k),t.id])));
}
function trackOf(p, keyword) {
  return p.map.get(key(keyword)) || 'other';
}
function mature(r, weeks) {
  return !r.recon_hold && !r.attribution_fault && r.settled_at && r.settled_at <= nowIso() && r.settled_at >= r.due_at && r.cost > 0 &&
    Number.isInteger(r.goal === 'growth' ? r.users : r.views) &&
    Date.parse(r.due_at) - Date.parse(r.signed_at) === weeks * 604800000;
}
function stats(rows, rule) {
  const s = policy.summarize(rows,rule);
  // A single outstanding creator must not be enough to pass the cost gate.
  const grouped = new Map();
  for (const r of rows) {
    const g = grouped.get(r.channel_id) || {cost:0,results:0};
    g.cost += r.cost;
    g.results += rule.goal === 'growth' ? r.users : r.views;
    grouped.set(r.channel_id,g);
  }
  const unit = rule.goal === 'growth' ? 1 : 1000;
  const robust = s.n >= Math.max(3,rule.min_creators) && s.results > 0 && !s.over &&
    [...grouped.values()].every(g => (s.cost-g.cost)*unit <= (s.results-g.results)*rule.unit_limit);
  // For budget shifts, recompute productivity without the most
  // influential creator. One exceptional partner cannot drive a reallocation.
  const rate = s.cost ? s.results / s.cost : 0;
  const floor = [...grouped.values()].reduce((min,g) =>
    g.cost === s.cost ? 0 : Math.min(min,(s.results-g.results)/(s.cost-g.cost)),rate);
  return {...s,robust,rate,floor};
}

// Transfer only the topic and aggregate evidence. No channel records,
// model weights, signing prices or foreign-language search strings cross over.
function transfers(db, market, goal, weeks) {
  const out = [];
  for (const source of db.raw.prepare('SELECT * FROM cost_rules WHERE market<>? AND goal=?').all(market,goal)) {
    if (policy.holdsFor(db,source.market,goal).length) continue;
    const base = read(db,source.market,goal) || {tracks:catalog(db,source.market)};
    const map = index(base);
    const rows = db.raw.prepare('SELECT * FROM placements WHERE market=? AND goal=? AND settled_at IS NOT NULL').all(source.market,goal)
      .filter(r => mature(r,weeks) && !parseJson(r.snapshot)?.reserve);
    for (const t of base.tracks) {
      const s = stats(rows.filter(r => {
        const snap = parseJson(r.snapshot,{});
        return (snap.strategy?.track || map.get(key(snap.keyword))) === t.id;
      }),source);
      if (s.robust) out.push({source:source.market,track:t.id, creators:s.n,results:s.results});
    }
  }
  return out;
}

function split(rule, totals, buckets) {
  const pool = Math.floor(rule.monthly_cap * 3 / 10);
  const unknown = Math.floor(rule.monthly_cap / 10);
  const main = rule.monthly_cap - pool - unknown;
  const a = totals.manual, b = totals.transfer;
  let share = 0.5;
  if (!buckets.includes('manual') && !buckets.includes('transfer')) share = 0.5;
  else if (!buckets.includes('manual')) share = 0;
  else if (!buckets.includes('transfer')) share = 1;
  else if (a.n >= rule.min_creators && b.n >= rule.min_creators && a.floor+b.floor > 0)
    share = Math.max(0.1, Math.min(0.9, a.floor / (a.floor+b.floor)));
  const manual = Math.round(pool * share);
  return {main, manual, transfer:pool-manual, unknown};
}

function build(db, market, goal, weeks, placements) {
  const plan = read(db,market,goal);
  if (!plan) return null;
  const rule = policy.budget(db,market,goal);
  const foreign = transfers(db,market,goal,weeks);
  const map = index(plan);
  const buckets = Object.fromEntries(plan.tracks.map(t => [t.id,t.id === plan.main ? 'main' :
    t.manual ? 'manual' : foreign.some(f => f.track === t.id) ? 'transfer' : 'unknown']));
  buckets.other = 'unknown';
  const rows = (placements || db.raw.prepare('SELECT * FROM placements WHERE market=?').all(market))
    .filter(r => r.goal === goal).map(r => {
      const snap = parseJson(r.snapshot,{});
      const track = snap.strategy?.track || map.get(key(snap.keyword)) || 'other';
      return {...r,snap,track,bucket:snap.strategy?.bucket || 'main'};
    });
  const valid = rows.filter(r => mature(r,weeks) && !r.snap.reserve);
  const totals = {};
  for (const b of ['main','manual','transfer','unknown']) {
    totals[b] = stats(valid.filter(r => buckets[r.track] === b),rule);
    totals[b].used = rows.filter(r => r.bucket === b && r.signed_at.startsWith(rule.month))
      .reduce((s,r) => s + (r.settled_at ? r.cost : Math.max(r.quote,r.accrued || 0)),0);
  }
  const caps = split(rule,totals,Object.values(buckets));
  const shared = Math.max(0,caps.manual+caps.transfer-totals.manual.used-totals.transfer.used);
  for (const [b,s] of Object.entries(totals)) {
    s.cap = caps[b];
    s.left = !Object.values(buckets).includes(b) ? 0 : Math.max(0,Math.min(rule.remaining,s.cap-s.used,['manual','transfer'].includes(b) ? shared : Infinity));
  }
  const trials = db.raw.prepare('SELECT * FROM track_trials WHERE market=? AND goal=?').all(market,goal);
  const failure = require('./failure-learning');
  const signals = new Set(failure.signals(rows,rule,weeks).map(p=>p.key));
  const activePilots = new Set(failure.trials(db,market,goal).filter(p=>signals.has(p.signal.key)).map(p=>p.cohort));
  const perTrack = plan.tracks.map(t => ({...t,bucket:buckets[t.id],
    ...stats(valid.filter(r => r.track === t.id),rule)}));
  return {plan,rule,map,buckets,totals,foreign,perTrack,rows,valid,weeks,trials,
    picked:new Map(trials.filter(r => r.selected && !r.placement_id && (r.arm !== 'failure' || activePilots.has(r.cohort))).map(r => [r.channel_id,r]))};
}

function keywords(db,market,all) {
  const goal = currentGoal(db,market);
  const p = read(db,market,goal);
  if (!p) return null;
  const {n} = db.raw.prepare('SELECT COUNT(*) AS n FROM agent_runs WHERE market=?').get(market);
  const primary = p.tracks.find(t => t.id === p.main);
  const peers = p.tracks.filter(t => t !== primary);
  const slots = Math.min(20, all.markets[market].fixed.length);
  // Alternate the actual main search term, even with a one-query allowance.
  const words = [];
  const revisit = peers.find(t => p.history[t.id]?.revisit);
  const focus = Math.max(1,Math.min(Math.ceil(slots/2),primary.terms.length-1));
  for (let i=0; i<slots; i++) {
    const j = Math.floor(i/2);
    const t = i%2 || j>=focus ? (i === 1 && revisit && n%2 === 0 ? revisit : peers[(n+i)%peers.length]) : primary;
    const term = t.terms[(n+j)%t.terms.length];
    if (!words.includes(term)) words.push(term);
  }
  return {goal,epoch:p.epoch,words,main:p.main};
}

function experimentBand(score) {
  return score >= 70 ? '70–100' : score >= 45 ? '45–69' : score >= 30 ? '30–44' : score >= 15 ? '15–29' : '0–14';
}

function summary(db,s) {
  const {plan,rule,totals,foreign,perTrack,trials} = s;
  const {recent,...visible} = plan;
  return {plan:visible,totals,foreign,perTrack,month:rule.month,
    trials:require('./track-trials').report(db,trials,s.rows,rule),
    events: db.raw.prepare(`SELECT id,at,kind,details FROM track_events WHERE market=? AND goal=?
      ORDER BY id DESC LIMIT 15`).all(plan.market,plan.goal).map(e => ({...e,details:parseJson(e.details)}))};
}
function disabled(db, market,goal,weeks) {
  return {plan:null,defaults,tracks:catalog(db,market),foreign:transfers(db,market,goal,weeks)};
}

// An enrollment never follows a later change in keyword mapping.
function allocation(s,id,keyword) {
  const pilot = s.picked.get(id);
  const track = pilot?.track || trackOf(s,keyword);
  const bucket = s.buckets[track];
  const remaining = Math.min(s.totals[bucket].left,pilot?.cap ?? Infinity);
  return {track,bucket,keyword,remaining,revision:s.plan.revision,
    ...(pilot ? {pilot:pilot.cohort,weeks:pilot.weeks,original:pilot.original,band:pilot.band,arm:pilot.arm,cap:pilot.cap} : {})};
}
function weights(s,track,tier) {
  const model = s.plan.models[track+':'+tier];
  return model?.weeks === s.weeks ? model : null;
}

function learn(db,rule,placements,weeks) {
  const p = read(db,rule.market,rule.goal);
  if (!p) return;
  const s = build(db,rule.market,rule.goal,weeks,placements);
  const trials = require('./track-trials');
  const paused = policy.holdsFor(db,p.market,p.goal).length > 0 || !s.rule.remaining ||
    require('./trial-batches').latest(db,p.market)?.status === 'paused';
  for (const track of p.tracks) {
    const state = p.history[track.id];
    const rows = s.rows.filter(r => r.track === track.id && r.snap.strategy && !r.snap.reserve);
    if (state?.reason === 'weak' && !state.revisit && p.goal === 'growth') {
      const early = trials.earlyResults(rows,state.cohort,rule);
      if (early && !paused) {
        state.revisit = nowIso();
        log(db,p,'revisit',{track:track.id,...early});
        notify(db,p.market,'medium',track.id+' · 试投早期成本达标，重新探索原赛道');
      }
    }
    for (const tier of ['P1','P2','P3']) {
      const id = track.id+':'+tier;
      const current = weights(s,track.id,tier);
      const data = rows.filter(r => mature(r,weeks) && !r.snap.advancement &&
        (r.snap.strategy.pilot ? require('./priority').tierOf(r.snap.strategy.original) : r.tier) === tier)
        .map(r => ({...r, features:r.snap.features})).filter(r => r.features?.length === 3 && r.features.every(Number.isFinite));
      if (current) {
        const live = rows.filter(r => mature(r,weeks) && r.snap.strategy.model === current.id);
        if (stats(live,rule).over) {
          delete p.models[id];
          p.history[id] = {retired:nowIso()};
          log(db,p,'rollback',{track:track.id,tier,model:current.id});
          notify(db,p.market,'large',id+' · 赛道模型超出成本上限，已恢复基础排序');
          continue;
        }
      }
      if (paused || data.length < 20) continue;
      const active = current?.weights || rank.current(db,p.market,p.goal,tier).weights;
      const since = current?.at || p.history[id]?.retired;
      const proposal = rank.propose(data,active,since);
      if (!proposal.proposal) continue;
      const seen = new Set();
      const unique = data.filter(r => !since || r.signed_at > since)
        .sort((a,b) => a.signed_at.localeCompare(b.signed_at))
        .filter(r => !seen.has(r.channel_id) && seen.add(r.channel_id));
      const test = unique.slice(Math.floor(unique.length*0.6));
      // Re-rank the validation set with each creator removed, including
      // those near the selection boundary. Never delete a real settlement.
      const stable = test.every(r => {
        const rest = test.filter(v => v !== r);
        return rank.evaluate(rest,proposal.proposal) > rank.evaluate(rest,active);
      });
      if (!stable || proposal.after * rule.unit_limit < (rule.goal === 'growth' ? 10000 : 10000000)) continue;
      p.models[id] = {id:newId(),weeks,at:nowIso(),weights:proposal.proposal,before:proposal.before,after:proposal.after,n:proposal.n};
      log(db,p,'weights',{track:track.id,tier,...p.models[id]});
      notify(db,p.market,'medium',id+' · 已按成熟结算更新独立排序权重');
    }
  }
  save(db,p);
}

async function finish(db,runId,selection) {
  const { context } = require('./decision-context');
  if (!selection) return;
  await db.transaction(async tx => {
    const run = tx.raw.prepare(`SELECT r.*,s.status AS complete,s.error AS search_error FROM agent_runs r
      LEFT JOIN searches s ON r.search_id=s.id WHERE r.id=?`).get(runId);
    const p = read(tx,run.market,selection.goal);
    if (!p || p.epoch !== selection.epoch || currentGoal(tx,run.market)!==p.goal ||
        tx.raw.prepare('SELECT 1 FROM track_events WHERE run_id=?').get(runId)) return;
    const steps = parseJson(run.steps,[]);
    const plan = steps.find(x => x.key === 'plan')?.detail;
    const search = steps.find(x => x.key === 'search');
    const ok = run.status === 'done' && run.complete === 'complete' && !run.search_error &&
      search?.status === 'done' && !search.detail?.quota_exhausted &&
      !plan?.searched?.some(q => q.errors) && ![plan?.stop_reason,plan?.history_stop,plan?.leftover_stop].some(reason => ['quota_exhausted','llm_error'].includes(reason));
    const ctx = await context(tx,run.market);
    const s = ctx.strategy;
    const words = new Set();
    const ids = new Set();
    const fresh = new Set();
    for (const h of tx.raw.prepare(`SELECT h.channel_id,h.keyword,c.found_run_id FROM search_hits h
        JOIN channels c ON c.id=h.channel_id WHERE h.search_id=? AND c.country=?`).all(run.search_id,run.market)) {
      if (trackOf(s,h.keyword) !== p.main) continue;
      ids.add(h.channel_id);
      words.add(key(h.keyword));
      if (h.found_run_id === runId) fresh.add(h.channel_id);
    }
    const opts = p.options;
    const candidates = new Map(ctx.creators.map(c => [c.id,c]));
    const event = {track:p.main,runId,hits:ids.size,added:fresh.size,words:[...words],ok};
    const valid = ok && ids.size >= opts.hits && !policy.holdsFor(tx,p.market,p.goal).length && s.rule.remaining > 0;
    // A run can discover far more creators than it can score. Hold open the
    // last runs and re-evaluate their qualification only once the queue drains.
    const recent = valid ? [...(p.recent || []),{...event,ids:[...fresh]}].slice(-Math.max(12,opts.runs*2)) : [];
    for (const r of recent) {
      if (r.reason || !r.ids) continue;
      const pool = r.ids.map(id => candidates.get(id));
      const complete = pool.every(c => c && c.llm_score != null && !c.incomplete);
      if (complete) r.qualified = pool.filter(c => c.reachable && !c.risk && !c.reserve &&
        c.tier !== 'P3' && !['rejected','anomaly','adjacent_review'].includes(c.block)).length;
      if (r.added*100 <= opts.low*r.hits) r.reason = 'saturated';
      else if (complete && r.added*100 >= opts.high*r.hits && r.qualified*100 <= opts.qualified*r.added) r.reason = 'weak';
      if (complete || r.reason) delete r.ids;
    }
    p.recent = recent;
    const latest = recent.at(-1);
    log(tx,p,'search',{...event,reason:latest?.reason,qualified:latest?.qualified},runId);
    p.streak = [];
    let reason;
    for (const r of [...recent].reverse()) {
      if (r.ids && !reason) continue;
      if (!r.reason || (reason && r.reason !== reason)) break;
      reason = r.reason;
      p.streak.unshift(r);
      if (p.streak.length === opts.runs) break;
    }
    if (p.streak.length >= opts.runs && new Set(p.streak.flatMap(r => r.words)).size >= opts.terms &&
        new Set(p.streak.map(r => [...r.words].sort().join('|'))).size > 1) {
      const choices = s.perTrack.filter(t => t.id !== p.main && !t.over &&
        (!p.history[t.id] || p.history[t.id].revisit || Date.now()-Date.parse(p.history[t.id].at) >= opts.cooldown*86400000));
      const merit = t => t.robust ? 4 : t.bucket === 'transfer' ? 3 : t.manual ? 2 : 1;
      const next = choices.sort((a,b) => merit(b)-merit(a) || b.floor-a.floor)[0];
      if (next) {
        const old = p.main;
        const pilot = reason === 'weak' ? require('./track-trials').draw(tx,ctx,old,'stratified',opts.perBand,true) : null;
        p.history[old] = {at:nowIso(),reason,cohort:pilot?.cohort || null};
        log(tx,p,'switch',{from:old,to:next.id,reason,runs:p.streak.map(r => r.runId),sample:pilot?.count || 0});
        p.main = next.id;
        p.epoch = p.revision = newId();
        p.streak = [];
        p.recent = [];
        notify(tx,p.market,'large',p.goal+' · 主力赛道 '+old+' → '+p.main+'，保留原有费用承诺');
      }
    }
    save(tx,p);
  });
}

module.exports = {configure,read,currentGoal,build,keywords,finish,summary,disabled,allocation,weights,learn,experimentBand,transfers};
