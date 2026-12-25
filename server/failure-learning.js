const {nowIso,parseJson} = require('./util');

function outcomeState(p) {
  if (p.goal !== 'growth') return null;
  if (p.recon_hold) return 'reconciliation';
  if (p.attribution_fault) return 'attribution_fault';
  if (p.settled_at && p.settled_at >= p.due_at && p.settled_at <= nowIso() && p.users != null)
    return p.users === 0 ? 'final_zero' : 'final';
  const feedback = parseJson(p.feedback);
  const users = feedback?.periods?.at(-1)?.users;
  if (feedback?.stale || users == null) return 'awaiting';
  return users === 0 ? 'weekly_zero' : 'weekly';
}

function signals(rows,rule,weeks) {
  if (rule?.goal !== 'growth') return [];
  const groups = new Map();
  const cutoff = new Date(Date.now()-90*86400000).toISOString();
  for (const p of rows) {
    if (p.market !== rule.market || !['final','final_zero'].includes(outcomeState(p)) ||
        p.settled_at < cutoff || !(p.cost > 0) || Date.parse(p.due_at)-Date.parse(p.signed_at) !== weeks*604800000) continue;
    const snap = parseJson(p.snapshot,{});
    const track = snap.strategy?.track;
    const keyword = snap.keyword?.trim().toLowerCase();
    if (!track || !keyword || snap.strategy.pilot) continue;
    const key = JSON.stringify([track,keyword,p.tier,weeks]);
    if (!groups.has(key)) groups.set(key,new Map());
    const peers = groups.get(key);
    const creator = peers.get(p.channel_id) || {cost:0,users:0};
    creator.cost += p.cost;
    creator.users += p.users;
    peers.set(p.channel_id,creator);
  }
  const proposals = [];
  for (const [key,peers] of groups) {
    const rows = [...peers.values()];
    const limit = rule.unit_limit;
    const weak = rows.filter(r=>r.cost > limit*r.users).length;
    if (weak < Math.max(3,rule.min_creators) || weak*2 <= rows.length) continue;
    const cost = rows.reduce((sum,r)=>sum+r.cost,0);
    const users = rows.reduce((sum,r)=>sum+r.users,0);
    if (rows.some(r=>cost-r.cost <= limit*(users-r.users))) continue;
    const [track,keyword,tier] = JSON.parse(key);
    proposals.push({key,track,keyword,tier,weeks,limit,cost,users,weak,creators:rows.length});
  }
  return proposals;
}

function trials(db,market,goal) {
  return db.raw.prepare("SELECT details FROM track_events WHERE market=? AND goal=? AND kind='trial' ORDER BY id DESC")
    .all(market,goal).map(r=>parseJson(r.details)).filter(r=>r?.design==='failure');
}

function report(db,ctx) {
  const proposals = signals(ctx.placements,ctx.strategy?.rule,ctx.weeks);
  const byId = new Map(ctx.placements.map(p=>[p.id,p]));
  const pilots = trials(db,ctx.market,ctx.goal).map(({cohort,count,signal})=>{
    const rows = (ctx.strategy?.trials || []).filter(t=>t.cohort===cohort).map(t=>byId.get(t.placement_id));
    const final = rows.filter(p=>p?.settled_at);
    const cost = final.reduce((sum,p)=>sum+p.cost,0);
    const users = final.reduce((sum,p)=>sum+p.users,0);
    let status = final.length<count && !proposals.some(p=>p.key===signal.key) ? 'expired' : 'pending';
    if (final.length===count) {
      if (final.some(p=>!['final','final_zero'].includes(outcomeState(p)))) status='inconclusive';
      else status = final.every(p=>users>p.users && cost-p.cost <= signal.limit*(users-p.users)) ? 'passed':'failed';
    }
    return {cohort,signal,count,settled:final.length,cost,users,status};
  });
  return {proposals,pilots};
}

async function enroll(db,rule,placements,weeks) {
  const proposals = signals(placements,rule,weeks);
  if (!proposals.length) return;
  const prior = trials(db,rule.market,rule.goal);
  const fresh = proposals.filter(p=>!prior.some(t=>t.signal.key===p.key));
  if (!fresh.length) return;
  const ctx = await require('./decision-context').context(db,rule.market);
  if (ctx.goal !== rule.goal || !ctx.strategy || ctx.batch?.status !== 'open' || ctx.batch.goal !== ctx.goal) return;
  for (const signal of fresh) {
    if (!ctx.strategy.perTrack.some(t=>t.id===signal.track)) continue;
    if (require('./track-trials').draw(db,ctx,signal.track,'failure',3,true,signal)) break;
  }
}

module.exports = {outcomeState,signals,trials,report,enroll};
