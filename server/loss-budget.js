// All amounts are CNY cents. The contingency is inside the operator's
// ceiling. Normal allocations can never spend the contingency.
const {fail, nowIso, parseJson} = require('./util');
const {notify} = require('./policy-notices');
const {money} = require('./trial-batches');

const read = (db,market,goal) => db.raw.prepare('SELECT * FROM loss_rules WHERE market=? AND goal=?').get(market,goal);
const valid = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e11;
const actual = p => Math.max(0,p.cost - (p.contribution ?? 0));

function configure(db,market,goal,b) {
  if (!valid(b.buffer) || b.buffer >= money(b.cap) ||
      !['launch','growth','mature'].includes(b.stage) || !['low','normal','high'].includes(b.competition) ||
      !Number.isInteger(b.minimum) || b.minimum<5 || b.minimum>10000)
    throw fail('LOSS_RULE','Check the loss ceiling, contingency and learning parameters');
  db.raw.prepare(`INSERT INTO loss_rules VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(market,goal) DO UPDATE SET cap=excluded.cap,buffer=excluded.buffer,stage=excluded.stage,
    competition=excluded.competition,minimum=excluded.minimum`)
    .run(market,goal,b.cap,b.buffer,b.stage,b.competition,b.minimum,nowIso());
  notify(db,market,'large',goal+' · 已更新亏损上限和风险准备金');
}

function quantile(rule) {
  const stage = {launch:0.80,growth:0.90,mature:0.95}[rule.stage];
  return Math.min(0.99,stage+({low:0.05,normal:0,high:-0.05}[rule.competition]));
}

// Compare the prediction recorded at the same week to eventual losses.
// Exclude repeat creators, future outcomes and orders with missing value.
function calibration(db,rule,p,week) {
  const rows = db.raw.prepare(`SELECT a.channel_id,a.cost,a.contribution,a.quote,f.base,f.data
    FROM loss_forecasts f JOIN placements a ON a.id=f.placement_id
    WHERE a.market=? AND a.goal=? AND a.tier=? AND a.channel_id<>? AND f.week=?
      AND a.recon_hold=0 AND a.attribution_fault IS NULL AND a.contribution IS NOT NULL AND a.settled_at>=a.due_at AND a.settled_at<=?
      AND f.at<a.settled_at AND a.cost>0 ORDER BY a.settled_at DESC`)
    .all(rule.market,rule.goal,p.tier,p.channel_id,week,nowIso());
  const seen = new Set(), errors = [];
  for (const r of rows) {
    const d=parseJson(r.data,{});
    if (seen.has(r.channel_id) || d.weeks !== p.weeks || d.track !== p.track || d.legacy || d.stale) continue;
    seen.add(r.channel_id);
    errors.push((actual(r)-r.base)/r.quote);
  }
  errors.sort((a,b)=>a-b);
  const n=errors.length, q=quantile(rule);
  return {n,q,underestimated:errors.filter(v=>v>0).length,error:n >= rule.minimum ? errors[Math.ceil(n*q)-1] : null};
}

function forecast(db,rule,p,period=null,history=null) {
  const week=period?.week || 0;
  const evidence=calibration(db,rule,p,week);
  const share=history?.curve?.find(x=>x.week===week)?.share;
  let users=p.users;
  if (evidence.error != null && period && period.users != null && (history?.n-(history?.zero || 0))>=rule.minimum &&
      share>0 && share<=1 && rule.goal==='growth') {
    // Cap extrapolation: a single early spike cannot erase the entire reserve.
    users=Math.min(Math.round(period.users/share),Math.ceil(p.users*1.25));
  }
  const cost=Math.max(p.quote,period?.cost || 0);
  const base=Math.max(0,cost-Math.min(cost,users*p.unit_value));
  const reserved=Math.max(Math.ceil(base*0.75),base+Math.ceil((evidence.error ?? 0)*p.quote));
  return {week,base,reserved,data:{...p,users_at_forecast:users,share:share ?? null,...evidence}};
}

function insert(db,id,f) {
  db.raw.prepare(`INSERT OR IGNORE INTO loss_forecasts(placement_id,week,at,base,reserved,data)
    VALUES(?,?,?,?,?,?)`).run(id,f.week,nowIso(),f.base,f.reserved,JSON.stringify(f.data));
}

function report(db,market,goal) {
  const rule=read(db,market,goal);
  if (!rule) return null;
  const rows=db.raw.prepare(`SELECT p.id,p.cost,p.contribution,p.settled_at,p.accrued,p.quote,p.feedback,
    first.reserved AS planned,last.reserved,last.week,last.data FROM placements p
    LEFT JOIN loss_forecasts first ON first.placement_id=p.id AND first.week=0
    LEFT JOIN loss_forecasts last ON last.placement_id=p.id AND last.week=(
      SELECT MAX(week) FROM loss_forecasts WHERE placement_id=p.id)
    WHERE p.market=? AND p.goal=? AND (first.placement_id IS NOT NULL OR p.settled_at IS NULL OR p.settled_at>=?)`)
    .all(market,goal,rule.started);
  let realized=0,pending=0,ordinary=0,surprise=0,missing=0;
  const detail=[];
  for (const r of rows) {
    const planned=r.planned ?? r.quote;
    const feedback=parseJson(r.feedback);
    const stale=feedback?.stale || (r.week>0 && feedback?.periods?.at(-1)?.week!==r.week);
    const current=r.settled_at ? actual(r) : Math.max(r.reserved ?? planned,
      stale ? planned : 0, r.accrued > r.quote ? r.accrued-r.quote+planned : 0);
    if (r.settled_at) {
      realized+=current;
      if (r.contribution==null) missing++;
    } else pending+=current;
    ordinary+=Math.min(current,planned);
    surprise+=Math.max(0,current-planned);
    const evidence=parseJson(r.data,{});
    detail.push({id:r.id,planned,current,week:r.week,n:evidence.n ?? 0,underestimated:evidence.underestimated ?? 0,adjusted:evidence.error!=null});
  }
  const {unassigned}=db.raw.prepare("SELECT COALESCE(SUM(suspense),0) unassigned FROM cash_payments WHERE market=? AND goal=? AND paid>=?")
    .get(market,goal,rule.started.slice(0,10));
  pending+=unassigned;
  ordinary+=unassigned;
  const used=realized+pending;
  const buffer_used=Math.min(rule.buffer,surprise);
  const available=Math.max(0,rule.cap-rule.buffer-ordinary-Math.max(0,surprise-rule.buffer));
  return {...rule,realized,pending,unassigned,missing,used,ordinary,surprise,buffer_used,available,detail,
    quantile:quantile(rule),over:used>rule.cap};
}

// Existing open placements are covered even if the rule was activated later.
function refresh(db,market,goal,rows) {
  const rule=read(db,market,goal);
  if (!rule) return;
  for (const r of rows) {
    if (r.goal!==goal || r.settled_at) continue;
    const first=db.raw.prepare('SELECT data FROM loss_forecasts WHERE placement_id=? AND week=0').get(r.id);
    if (!first) {
      insert(db,r.id,{week:0,base:r.quote,reserved:r.quote,data:{legacy:true}});
      continue;
    }
    const data=parseJson(first.data,{});
    const feedback=parseJson(r.feedback);
    const period=feedback?.periods?.at(-1);
    if (!period || period.week>data.weeks || data.legacy || feedback.stale || period.users==null || !(period.cost>0) ||
        db.raw.prepare('SELECT 1 FROM loss_forecasts WHERE placement_id=? AND week=?').get(r.id,period.week)) continue;
    insert(db,r.id,forecast(db,rule,data,period,feedback.history));
  }
  const s=report(db,market,goal);
  if (s.over && !db.raw.prepare("SELECT 1 FROM cost_holds WHERE market=? AND goal=? AND scope='loss' AND resumed_at IS NULL").get(market,goal)) {
    const evidence={limit:s.cap,reserved:s.used,realized:s.realized,pending:s.pending,buffer_used:s.buffer_used};
    const at=nowIso();
    const row=db.raw.prepare(`INSERT INTO cost_holds(market,goal,scope,evidence,signature,at)
      VALUES(?,?,'loss',?,?,?)`).run(market,goal,JSON.stringify(evidence),'loss-'+require('./util').newId(),at);
    notify(db,market,'critical',goal+' · 亏损预算超限，已暂停新增投放。已亏损与预留合计 ¥'+
      (s.used/100).toFixed(2)+'，上限 ¥'+(s.cap/100).toFixed(2)+'，请介入。','hold-'+row.lastInsertRowid);
  }
}

function estimate(db,ctx,c,b) {
  const rule=read(db,ctx.market,ctx.goal);
  const prepay=money(b.quote);
  if (!rule) return {quote:prepay};
  if (!valid(b.reward) || !valid(b.expected_users) || !valid(b.unit_value) ||
      !Number.isSafeInteger(b.expected_users*b.unit_value) || b.expected_users*b.unit_value>1e12)
    throw fail('FORECAST','Enter expected reward, activated users and per-user contribution');
  const quote=money(prepay+b.reward);
  const f=forecast(db,rule,{quote,prepay,reward:b.reward,users:b.expected_users,unit_value:b.unit_value,
    channel_id:c.id,tier:c.tier,weeks:ctx.weeks,track:c.strategy?.track ?? null});
  const available=report(db,ctx.market,ctx.goal).available;
  return {quote,f,available,fits:f.reserved<=available && available>0};
}
module.exports={read,configure,report,refresh,estimate,insert,forecast};
