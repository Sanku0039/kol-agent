const {parseJson,nowIso,fail}=require('./util');
const {MARKETS}=require('./kol-agent');
const defaults={workers:4,stages:{plan:1,search:1,contacts:2,score:2,draft:2,send:1},minimum:20};

function rules(db) {
  return parseJson(db.raw.prepare("SELECT value FROM settings WHERE key='dispatch'").get()?.value,defaults);
}

function configure(db,input) {
  if (!Number.isInteger(input.workers) || input.workers<1 || input.workers>16 ||
      !Number.isInteger(input.minimum) || input.minimum<5 || input.minimum>10000)
    throw fail('DISPATCH','Check worker count and learning minimum');
  const stages={};
  for(const key of Object.keys(defaults.stages)) {
    const value=input.stages?.[key];
    if (!Number.isInteger(value)||value<1||value>input.workers) throw fail('DISPATCH','Check stage capacity');
    stages[key]=value;
  }
  db.raw.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('dispatch',?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
    .run(JSON.stringify({workers:input.workers,minimum:input.minimum,stages}),nowIso());
}

function allocation(db,markets=MARKETS) {
  const {minimum}=rules(db);
  const rows=db.raw.prepare(`SELECT * FROM placements WHERE recon_hold=0 AND attribution_fault IS NULL AND settled_at>=due_at AND settled_at<=?
    AND cost>0 ORDER BY settled_at DESC`).all(nowIso());
  const evidence=markets.map(market=>{
    const goal=parseJson(db.raw.prepare('SELECT value FROM settings WHERE key=?').get('goal_'+market)?.value,'growth');
    const seen=new Set();
    const peers=rows.filter(row=>row.market===market && row.goal===goal &&
      (goal==='reach'?row.views:row.users)!=null && !seen.has(row.channel_id) && seen.add(row.channel_id)).slice(0,100);
    const rates=peers.map(row=>(goal==='reach'?row.views:row.users)/row.cost).sort((a,b)=>a-b);
    const median=rates.length ? rates[Math.floor(rates.length/2)] : 0;
    const plan=parseJson(db.raw.prepare("SELECT plan FROM track_plans WHERE market=? AND goal='growth'").get(market)?.plan);
    const saturated=plan?.streak?.length>=plan?.options?.runs && plan.streak.every(item=>item.reason==='saturated');
    return {market,goal,n:peers.length,median,saturated,learned:peers.length>=minimum};
  });
  const weights=evidence.map(row=>{
    const known=evidence.filter(other=>other.learned && other.goal===row.goal);
    const typical=known.length ? known.reduce((sum,other)=>sum+other.median,0)/known.length : 1;
    return Math.max(0.01,row.learned ? row.median/(typical || 1) : 1)*(row.saturated?0.5:1);
  });
  const total=weights.reduce((sum,value)=>sum+value,0);
  return evidence.map((row,index)=>({...row,share:0.5/markets.length+0.5*weights[index]/total}));
}

function report(db) {
  const jobs=db.raw.prepare(`SELECT stage,status,COUNT(*) count,
    AVG((julianday(started_at)-julianday(queued_at))*86400) wait_seconds,
    AVG((julianday(finished_at)-julianday(started_at))*86400) work_seconds
    FROM stage_jobs GROUP BY stage,status`).all();
  const model_holds=db.raw.prepare("SELECT COUNT(*) count,COALESCE(SUM(usd),0) usd FROM llm_reservations WHERE substr(at,1,7)=?")
    .get(nowIso().slice(0,7));
  return {rules:rules(db),allocation:allocation(db),jobs,model_holds};
}
module.exports={rules,configure,allocation,report,defaults};
