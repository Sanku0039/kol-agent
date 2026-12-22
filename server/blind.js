// The desk only receives an allowlist of fields, never a candidate object.
// It can record manual conversations, not send, negotiate or commit funds.
const {nowIso, newId, fail} = require('./util');
const {money} = require('./trial-batches');
const {tierOf} = require('./priority');
const {outreachEmailOf} = require('./outreach');
const {eligibility} = require('./eligibility');
const {shuffle,draw} = require('./track-trials');

function create(db,ctx,body) {
  if (typeof body.terms !== 'string' || !body.terms.trim() || body.terms.length>60 ||
      !Number.isInteger(body.followups) || body.followups<0 || body.followups>10)
    throw fail('PROTOCOL','Set a common reward schedule reference and follow-up count');
  const {cohort}=draw(db,ctx,body.track,'blind',body.size);
  const picks=shuffle(db.raw.prepare('SELECT * FROM track_trials WHERE cohort=?').all(cohort));
  const save=db.raw.prepare('INSERT INTO blind_cases VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const [i,p] of picks.entries()) {
    const id=newId();
    save.run(id,cohort,p.channel_id,ctx.market,ctx.goal,i,body.terms.trim(),body.followups,ctx.weeks,p.original,tierOf(p.original),nowIso());
    db.raw.prepare("INSERT INTO negotiation_rounds(case_id,round,state,position) VALUES(?,1,'ready',?)").run(id,i);
  }
}

function rows(db,market,goal) {
  return db.raw.prepare(`SELECT b.*,c.name,r.round,r.state,r.position AS sequence,r.first_offer,r.asking,r.agreed,
    r.followups AS done,r.contacted_at,r.finished_at,r.reason,t.placement_id
    FROM blind_cases b JOIN channels c ON c.id=b.channel_id JOIN negotiation_rounds r ON r.case_id=b.id
    JOIN track_trials t ON t.cohort=b.cohort AND t.channel_id=b.channel_id
    WHERE b.market=? AND b.goal=? ORDER BY t.at,b.cohort,r.round,r.position`).all(market,goal);
}

function desk(db,market) {
  const goal=require('./track-strategy').currentGoal(db,market);
  const list=rows(db,market,goal).filter(r=>!r.finished_at && !r.placement_id);
  const gates=eligibility(db,list.map(r=>r.channel_id),new Map(),true);
  const get=db.raw.prepare('SELECT channel_name,manual_email,contacts,youtube_id,country,email_status FROM candidates WHERE id=?');
  const out=[];
  let ready=false;
  for (const r of list) {
    const gate=gates.get(r.channel_id);
    if (!gate || gate.block || gate.risk || gate.reserve || gate.decision!=='approve' || gate.allocation?.pilot!==r.cohort) continue;
    const c=get.get(r.channel_id);
    const email=c && outreachEmailOf(c).email;
    if (!email || c.country!==market || c.email_status) continue;
    if (r.state==='ready') {
      if (ready) continue;
      ready=true;
    }
    out.push({id:r.id,name:c.channel_name,youtube:c.youtube_id,email,terms:r.terms,
      weeks:r.weeks,round:r.round,state:r.state,limit:r.followups,done:r.done,
      first_offer:r.first_offer,asking:r.asking});
  }
  return out;
}

function record(db,market,b,operator) {
  const c=desk(db,market).find(r=>r.id===b.id && r.round===b.round);
  if (!c || c.done!==b.done || c.state!==b.state) throw fail('STALE','Refresh the negotiation queue',409);
  const args=[c.id,c.round];
  if (b.action==='contact' && c.state==='ready') {
    db.raw.prepare(`UPDATE negotiation_rounds SET state='open',first_offer=?,contacted_at=?,operator=?
      WHERE case_id=? AND round=?`).run(money(b.offer),nowIso(),operator,...args);
    return;
  }
  if (c.state!=='open') throw fail('CONTACT','Record the first contact');
  if (b.action==='follow' && c.done<c.limit) {
    db.raw.prepare('UPDATE negotiation_rounds SET followups=followups+1 WHERE case_id=? AND round=?').run(...args);
    return;
  }
  if (!['agreed','price','declined','silent','optout'].includes(b.action) ||
      (b.action==='silent' && c.done<c.limit)) throw fail('ROUND','Check follow-ups or outcome');
  const price=b.action==='agreed'?money(b.agreed):null;
  const asking=b.asking==null?null:money(b.asking);
  const reason=typeof b.reason==='string'?b.reason.trim().slice(0,300):'';
  if (!price && !reason) throw fail('REASON','Record why the negotiation ended');
  db.raw.prepare(`UPDATE negotiation_rounds SET state=?,agreed=?,asking=?,reason=?,finished_at=?,operator=?
    WHERE case_id=? AND round=?`).run(b.action,price,asking,reason,nowIso(),operator,...args);
  if (b.action==='optout') {
    const r=db.raw.prepare('SELECT channel_id FROM blind_cases WHERE id=?').get(c.id);
    db.raw.prepare(`INSERT OR REPLACE INTO creator_reviews(channel_id,decision,fingerprint,note,at)
      VALUES(?,'reject','','Contact declined',?)`).run(r.channel_id,nowIso());
    db.raw.prepare("UPDATE emails SET status='draft',scheduled_at=NULL,sender_key=NULL WHERE channel_id=? AND status='scheduled'").run(r.channel_id);
  }
}

function second(db,ctx,cohort) {
  const all=rows(db,ctx.market,ctx.goal).filter(r=>r.cohort===cohort);
  if (all.some(r=>r.round>1 || !r.finished_at)) throw fail('ROUND','Finish the first round first');
  const rejected=db.raw.prepare("SELECT 1 FROM creator_reviews WHERE channel_id=? AND decision='reject'");
  const eligible=shuffle(all.filter(r=>['price','silent'].includes(r.state) && !rejected.get(r.channel_id)));
  if (!eligible.length) throw fail('ROUND','No eligible follow-ups');
  const save=db.raw.prepare("INSERT INTO negotiation_rounds(case_id,round,state,position) VALUES(?,2,'ready',?)");
  eligible.forEach((r,i)=>save.run(r.id,i));
}

function agreement(db,ctx,c,body) {
  const row=db.raw.prepare(`SELECT b.id,b.cohort,b.tier,b.original,b.terms,r.round,r.agreed,r.state
    FROM blind_cases b JOIN negotiation_rounds r ON r.case_id=b.id
    JOIN track_trials t ON t.cohort=b.cohort AND t.channel_id=b.channel_id
    WHERE b.channel_id=? AND t.placement_id IS NULL ORDER BY r.round DESC LIMIT 1`).get(c.id);
  if (!row) return;
  if (row.cohort!==c.strategy?.pilot || row.state!=='agreed' || row.agreed!==body.quote)
    throw fail('NEGOTIATION','Confirm the exact manually agreed prepayment first');
  return row;
}

function report(db,market,goal) {
  const cases=rows(db,market,goal);
  const groups=new Map();
  const results=new Map(db.raw.prepare('SELECT id,cost,users,settled_at,due_at,views FROM placements WHERE market=? AND goal=?')
    .all(market,goal).map(p=>[p.id,p]));
  for (const c of cases) {
    const key=[c.cohort,c.round,c.tier].join('/');
    if (!groups.has(key)) groups.set(key,{cohort:c.cohort,round:c.round,tier:c.tier,assigned:0,contacted:0,
      agreed:0,signed:0,settled:0,results:0,cost:0,obstacles:{},fees:[]});
    const g=groups.get(key);
    g.assigned++;
    if (c.contacted_at) g.contacted++;
    if (!c.finished_at) continue;
    if (!c.agreed) {
      g.obstacles[c.state]=(g.obstacles[c.state] || 0)+1;
      continue;
    }
    g.agreed++;
    const p=results.get(c.placement_id);
    if (p) g.signed++;
    if (!p?.settled_at || p.settled_at<p.due_at || p.settled_at>nowIso()) continue;
    g.fees.push(c.agreed);
    g.settled++;
    g.cost+=p.cost;
    g.results+=goal==='growth'?p.users:p.views;
  }
  for (const g of groups.values()) {
    g.signRate=g.contacted?g.signed/g.contacted:null;
    g.perContact=g.contacted && g.settled===g.signed && g.settled ? g.results/g.contacted : null;
    g.perDeal=g.settled ? g.results/g.settled : null;
    g.feeRange=g.settled ? [Math.min(...g.fees),Math.max(...g.fees)] : null;
    delete g.fees;
  }
  return {cases,groups:[...groups.values()]};
}

module.exports={create,desk,record,second,agreement,report};
