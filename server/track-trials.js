const { randomInt } = require('crypto');
const { nowIso, newId, fail, parseJson } = require('./util');
const { experimentBand } = require('./track-strategy');

function shuffle(rows) {
  for (let i=rows.length-1;i>0;i--) {
    const j = randomInt(i+1);
    [rows[i],rows[j]] = [rows[j],rows[i]];
  }
  return rows;
}

// The trial designs answer different questions. Random strata include low
// scores. Blind draws balance the three original tiers. The randomized ranking test must not condition its pool on a tier.
function draw(db,ctx,track,design,size,automatic=false,signal=null) {
  const s = ctx.strategy;
  if (!s?.perTrack.some(t => t.id === track) || !Number.isSafeInteger(size) || size<1 || size>20 ||
      !(['stratified','compare','blind'].includes(design) || (automatic && design === 'failure' && signal))) throw fail('TRIAL','Invalid pilot design');
  const prior = new Set([...s.trials,...ctx.placements].map(r => r.channel_id));
  const pool = shuffle(ctx.creators.filter(c => c.strategy?.track === track && !prior.has(c.id) &&
    (!signal || (c.tier === signal.tier && c.strategy.keyword && c.strategy.keyword.trim().toLowerCase() !== signal.keyword)) &&
    !c.contact && c.reachable && !c.risk && !c.reserve && !c.advancement && !c.incomplete &&
    !c.videos?.alerts?.length && [null,'p3','adjacent_review'].includes(c.block) &&
    Number.isFinite(c.llm_score) && (design !== 'compare' || Number.isFinite(c.rule_score))));
  const cohort = newId(), at = nowIso();
  const pilotBudget = s.rule.monthly_cap * s.plan.options.pilotPercent / 100;
  const cap = signal ? Math.floor(Math.min(pilotBudget,ctx.batch.remaining,s.totals[s.buckets[track]].left)/size) : Math.floor(pilotBudget);
  if (!cap) {
    if (automatic) return null;
    throw fail('TRIAL','Monthly cap is too small for a pilot');
  }
  const insert = db.raw.prepare(`INSERT INTO track_trials(market,goal,track,channel_id,cohort,at,arm,band,original,rule_score,selected,cap,weeks)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let count = 0;
  const enroll = (c,arm,selected) => {
    insert.run(ctx.market,ctx.goal,track,c.id,cohort,at,arm,experimentBand(c.llm_score),c.llm_score,c.rule_score,Number(selected),cap,ctx.weeks);
    if (selected) count++;
  };
  if (design === 'failure') {
    if (pool.length < size) return null;
    pool.slice(0,size).forEach(c => enroll(c,'failure',true));
  } else if (design === 'blind') {
    for (const tier of ['P1','P2','P3']) {
      const picks=pool.filter(c=>require('./priority').tierOf(c.llm_score)===tier).slice(0,size);
      if (picks.length!==size) throw fail('POOL','Not enough eligible creators in every tier');
      picks.forEach(c=>enroll(c,'blind',true));
    }
  } else if (design === 'compare') {
    // Each arm ranks a disjoint random half. Retain the non-selected
    // denominator so the same channel cannot be reassigned in a later draw.
    if (pool.length < 2*(size+1)) throw fail('POOL','Need more candidates than pilot slots in each arm');
    const half = Math.floor(pool.length/2);
    for (const [i,arm] of ['rule','model'].entries()) {
      const field = arm === 'rule' ? 'rule_score' : 'llm_score';
      pool.slice(i*half,(i+1)*half).sort((a,b) => b[field]-a[field])
        .forEach((c,j) => enroll(c,arm,j<size));
    }
  } else {
    const counts = new Map();
    for (const c of pool) {
      const band = experimentBand(c.llm_score);
      const n = counts.get(band) || 0;
      if (n >= size) continue;
      enroll(c,'stratified',true);
      counts.set(band,n+1);
    }
  }
  if (!count && !automatic) throw fail('POOL','No eligible unsampled candidates');
  if (!count) return null;
  db.raw.prepare(`INSERT INTO track_events(market,goal,at,kind,details) VALUES(?,?,?,'trial',?)`)
    .run(ctx.market,ctx.goal,at,JSON.stringify({cohort,track,design,count,automatic,signal:signal || undefined}));
  return {cohort,count};
}

function earlyResults(rows,cohort,rule) {
  if (!cohort) return null;
  const data = rows.filter(r => r.snap.strategy.pilot === cohort);
  const weeks = data.map(r => {
    const f = parseJson(r.feedback);
    if (r.recon_hold || r.attribution_fault || !f || f.stale || f.paused || f.early) return null;
    const w = f.periods?.[1] || f.periods?.[0];
    if (!w || w.users == null || !(w.cost>0) || !Number.isFinite(Date.parse(w.date)) || Date.parse(w.date) < Date.parse(r.signed_at.slice(0,10))+7*86400000 ||
        Date.parse(w.date)>Date.now()) return null;
    return {cost:w.cost,results:w.users};
  });
  if (weeks.length < Math.max(3,rule.min_creators) || weeks.some(w => !w)) return null;
  const cost = weeks.reduce((s,w)=>s+w.cost,0), users = weeks.reduce((s,w)=>s+w.results,0);
  if (weeks.some(w => cost-w.cost > (users-w.results)*rule.unit_limit)) return null;
  return {n:weeks.length,cost,users};
}

function report(db,trials,rows,rule) {
  const placements = new Map(rows.map(p => [p.id,p]));
  const sent = new Set(db.raw.prepare("SELECT channel_id FROM emails WHERE sent_at IS NOT NULL").all().map(r => r.channel_id));
  const manual = new Set(db.raw.prepare(`SELECT DISTINCT b.channel_id,b.cohort FROM blind_cases b
    JOIN negotiation_rounds r ON r.case_id=b.id WHERE r.contacted_at IS NOT NULL`).all().map(r=>r.cohort+'/'+r.channel_id));
  const groups = new Map();
  const histories = new Map();
  for (const p of rows) {
    if (!histories.has(p.channel_id)) histories.set(p.channel_id,[]);
    histories.get(p.channel_id).push(p);
  }
  for (const t of trials) {
    const p = placements.get(t.placement_id);
    const label = t.arm === 'stratified' ? t.band : t.arm;
    const window = t.weeks;
    const k = [t.track,label,window].join('/');
    if (!groups.has(k)) groups.set(k,{track:t.track,arm:label,weeks:window,assigned:0,selected:0,contacted:0,signed:0,
      settled:0,cost:0,results:0,pending:0,repeat:{n:0,cost:0,results:0},byCreator:[]});
    const r = groups.get(k);
    r.assigned++;
    if (!t.selected) continue;
    r.selected++;
    if (t.arm==='blind' ? manual.has(t.cohort+'/'+t.channel_id) : sent.has(t.channel_id)) r.contacted++;
    if (!p) continue;
    r.signed++;
    if (p.recon_hold || !p.settled_at || p.settled_at < p.due_at || p.settled_at > nowIso()) { r.pending++; continue; }
    r.settled++;
    const result = rule.goal === 'growth' ? p.users : p.views;
    r.cost += p.cost;
    r.results += result;
    r.byCreator.push([p.cost,result]);
    for (const x of histories.get(t.channel_id) || []) {
      if (x.recon_hold || x.signed_at <= p.signed_at || !x.settled_at || x.settled_at < x.due_at || x.settled_at > nowIso() ||
          Date.parse(x.due_at)-Date.parse(x.signed_at) !== window*604800000) continue;
      r.repeat.n++;
      r.repeat.cost += x.cost;
      r.repeat.results += rule.goal === 'growth' ? x.users : x.views;
    }
  }
  const unit = rule.goal === 'growth' ? 1 : 1000;
  return [...groups.values()].map(({byCreator,...r}) => {
    const costs = byCreator.map(([c,n]) => r.results>n ? Math.round(unit*(r.cost-c)/(r.results-n)) : null);
    return {...r,unit_cost:r.results ? Math.round(unit*r.cost/r.results) : null,
      max_without_one:costs.length && !costs.includes(null) ? Math.max(...costs) : null};
  });
}
module.exports = {shuffle,draw,earlyResults,report};
