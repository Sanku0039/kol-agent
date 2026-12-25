const {fail,nowIso} = require('./util');
const {rateAt} = require('./fx');
const {notify} = require('./policy-notices');

const DAY = 86400000;
const distance = (a,b) => Math.abs(Date.parse(a)-Date.parse(b))/DAY;
const validDate = s => typeof s==='string' && /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) &&
  new Date(s).toISOString().slice(0,10)===s && s<=nowIso().slice(0,10);
const identifier = s => typeof s==='string' && s.trim() && s.length<=128;
const kinds = ['prepay','activation','revenue','weekly'];
const convert = (minor,currency,day,rates) => Math.round(minor/(currency==='CNY'?1:rateAt(rates,currency,day)));

function ingest(db,market,goal,items) {
  if (!Array.isArray(items) || !items.length || items.length>1000) throw fail('PAYMENT','Provide 1–1000 confirmed debits');
  const rates=db.raw.prepare('SELECT * FROM fx_rates').all();
  const put=db.raw.prepare(`INSERT INTO cash_payments(source,reference,market,goal,payee,kind,currency,minor,cents,paid,service,order_ref)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of items) {
    if (!r || ![r.source,r.reference,r.payee].every(identifier) || !kinds.includes(r.kind) ||
        !['CNY','PKR','INR','BDT'].includes(r.currency) || !Number.isSafeInteger(r.minor) || r.minor<=0 || r.minor>1e11 ||
        !validDate(r.paid) || (r.service!=null && !validDate(r.service)) ||
        (r.placement_id!=null && !identifier(r.placement_id))) throw fail('PAYMENT','Check the statement fields, dates and amount in minor units');
    const data={source:r.source.trim(), reference:r.reference.trim(),market,goal,payee:r.payee.trim(),kind:r.kind,
      currency:r.currency,minor:r.minor,paid:r.paid,service:r.service??null,order_ref:r.placement_id??null};
    const prior=db.raw.prepare('SELECT * FROM cash_payments WHERE source=? AND reference=?').get(data.source,data.reference);
    if (prior) {
      if (Object.keys(data).some(k=>prior[k]!==data[k])) throw fail('PAYMENT_CONFLICT','The same statement reference has different details',409);
      continue;
    }
    const cents=convert(r.minor,r.currency,r.paid,rates);
    if (!Number.isSafeInteger(cents)) throw fail('FX','A valid dated exchange rate is required');
    put.run(data.source,data.reference,market,goal,data.payee,r.kind,r.currency,r.minor,cents,r.paid,data.service,data.order_ref);
  }
}

function setPayee(db,market,goal,id,payee) {
  if (!identifier(payee) || !db.raw.prepare('SELECT 1 FROM placements WHERE market=? AND goal=? AND id=?').get(market,goal,id))
    throw fail('PAYEE','Select a placement and enter its verified beneficiary ID');
  db.raw.prepare('INSERT INTO payment_payees VALUES(?,?) ON CONFLICT(placement_id) DO UPDATE SET payee=excluded.payee').run(id,payee.trim());
}

function resolve(db,market,goal,b) {
  if (!['included','extra','replace'].includes(b.decision) || !identifier(b.placement_id) || typeof b.note!=='string' || !b.note.trim() || b.note.length>500 ||
      !db.raw.prepare('SELECT 1 FROM placements WHERE market=? AND goal=? AND id=?').get(market,goal,b.placement_id))
    throw fail('RECON_REVIEW','Record the verified placement, accounting treatment and reason');
  if (b.decision==='included') {
    const order=db.raw.prepare('SELECT COALESCE(cost,accrued,0) cost FROM placements WHERE id=?').get(b.placement_id);
    const {paid}=db.raw.prepare("SELECT COALESCE(SUM(cents),0) paid FROM cash_payments WHERE related=? AND state<>'pending'").get(b.placement_id);
    const debit=db.raw.prepare("SELECT cents FROM cash_payments WHERE market=? AND goal=? AND id=?").get(market,goal,b.id);
    if (!debit || paid+debit.cents>order.cost) throw fail('RECON_COST','Confirmed debits exceed the recorded placement cost');
  }
  if (b.decision==='replace' && !db.raw.prepare("SELECT 1 FROM cash_payments WHERE id=? AND related=? AND reason='amount' AND slot IS NOT NULL").get(b.id,b.placement_id))
    throw fail('RECON_REVIEW','Choose the same placement and a uniquely matched book line');
  const row=db.raw.prepare(`UPDATE cash_payments SET override_id=?,decision=?,note=?,reviewed_at=?
    WHERE id=? AND market=? AND goal=? AND state='pending' AND decision IS NULL`)
    .run(b.placement_id,b.decision,b.note.trim(),nowIso(),b.id,market,goal);
  if (!row.changes) throw fail('STALE','Refresh the pending payment',409);
}

// The book has one prepayment and one combined reward amount per weekly date.
// Only bank-confirmed debits enter this ledger. Quotes never match payments.
function reconcile(db,market,placements) {
  const payments=db.raw.prepare('SELECT * FROM cash_payments WHERE market=? ORDER BY id').all(market);
  const changes=new Map();
  if (!payments.length) return changes;
  const rates=db.raw.prepare('SELECT * FROM fx_rates').all();
  const owners=new Map(db.raw.prepare('SELECT placement_id,payee FROM payment_payees').all().map(r=>[r.placement_id,r.payee]));
  const orders=new Map(placements.map(p=>[p.id,p]));
  const books=new Map();
  for (const r of db.raw.prepare(`SELECT p.id,d.currency,d.deal_date day,d.prepay_pkr amount,'prepay' kind
    FROM placements p JOIN deals d ON d.id=p.deal_id WHERE p.market=? AND d.estimated=0 AND d.excluded=0
    UNION ALL SELECT p.id,d.currency,w.pay_date,w.amount_pkr,'weekly' FROM placements p JOIN deals d ON d.id=p.deal_id
    JOIN deal_weeks w ON w.deal_id=d.id WHERE p.market=? AND d.estimated=0 AND d.excluded=0 AND w.estimated=0 AND w.counted=1`).all(market,market)) {
    if (!validDate(r.day) || !(r.amount>=0)) continue;
    if (!books.has(r.id)) books.set(r.id,[]);
    const minor=Math.round(r.amount*100);
    books.get(r.id).push({...r,minor,cents:convert(minor,r.currency,r.day,rates)});
  }
  const claimed=new Set(payments.filter(r=>r.decision==='replace').map(r=>JSON.stringify([r.override_id,r.kind==='prepay'?'prepay':'weekly',r.slot])));
  const groups=new Map();
  const holds=new Set();
  const save=db.raw.prepare('UPDATE cash_payments SET state=?,related=?,slot=?,delta=?,suspense=?,reason=? WHERE id=?');
  function record(r,p,state,reason,delta=0,suspense=0,line=null) {
    save.run(state,p?.id??null,line?.day??null,delta,suspense,reason,r.id);
    if (state==='pending') {
      if (p) holds.add(p.id);
      const gap=line && reason==='amount' ? r.cents-line.cents : suspense;
      notify(db,market,'critical','付款对账 #'+r.id+' · 待核金额 ¥'+(gap/100).toFixed(2)+
        '。已核对流水号、收款方、预付及周结、日期与币种。请在成本风控确认归属或金额。','payment:'+r.id+':'+reason+':'+gap);
    } else if (delta && p) {
      if (!changes.has(p.id)) changes.set(p.id,[]);
      changes.get(p.id).push({date:line?.day || r.service || r.paid,delta});
    }
  }
  for (const r of payments) {
    const ref=orders.get(r.override_id || r.order_ref);
    if (r.decision==='replace') {
      const line=(books.get(ref?.id) || []).find(l=>l.day===r.slot && (r.kind==='prepay')===(l.kind==='prepay'));
      record(r,ref,'replace','reviewed',r.cents-(line?.cents || 0),0,line || {day:r.slot});
      continue;
    }
    if (r.decision) {
      record(r,ref,r.decision,'reviewed',r.decision==='extra'?r.cents:0);
      continue;
    }
    const when=r.service || r.paid;
    const peers=placements.filter(p=>p.goal===r.goal && owners.get(p.id)===r.payee &&
      when>=p.signed_at.slice(0,10) && Date.parse(when)<=Date.parse(p.due_at.slice(0,10))+7*DAY);
    const p=r.order_ref ? (ref?.goal===r.goal ? ref : null) : peers.length===1 ? peers[0] : null;
    if (!p || !peers.includes(p)) {record(r,p,'pending','beneficiary',0,r.cents);continue;}
    const book=books.get(p.id) || [];
    const eligible=book.filter(l=>(r.kind==='prepay')===(l.kind==='prepay') &&
      (r.service ? l.day===r.service : distance(l.day,r.paid)<=7));
    const equals=l=>r.currency===l.currency ? r.minor===l.minor : r.cents===convert(l.minor,l.currency,r.paid,rates);
    const exact=eligible.filter(equals);
    const choices=exact.length ? exact : eligible;
    if (choices.length===1) {
      const line=choices[0];
      const key=JSON.stringify([p.id,line.kind,line.day]);
      if (claimed.has(key)) {record(r,p,'pending','claimed_book_entry',0,r.cents);continue;}
      if (!groups.has(key)) groups.set(key,{line,p,rows:[]});
      groups.get(key).rows.push(r);
    } else if (!choices.length && r.order_ref && r.service && book.length && (!p.settled_at || p.settled_week) &&
        distance(r.service,r.paid)<=7 && !book.some(l=>l.kind===(r.kind==='prepay'?'prepay':'weekly') && equals(l))) {
      record(r,p,'extra','missing_book_entry',r.cents);
    } else record(r,p,'pending',choices.length?'ambiguous':'missing_evidence',0,r.cents);
  }
  for (const {line,p,rows} of groups.values()) {
    const total=rows.reduce((n,r)=>n+r.cents,0);
    const sameCurrency=rows.every(r=>r.currency===line.currency);
    const sameDay=rows.every(r=>r.paid===rows[0].paid);
    const matches=sameCurrency ? rows.reduce((n,r)=>n+r.minor,0)===line.minor :
      sameDay && total===convert(line.minor,line.currency,rows[0].paid,rates);
    if (matches && (rows.length===1 || rows.every(r=>r.service===line.day))) {
      rows.forEach((r,i)=>record(r,p,'matched','book_entry',i===0 ? total-line.cents : 0,0,line));
    } else {
      let cover=line.cents;
      for (const r of rows) {
        const covered=Math.min(cover,r.cents);
        cover-=covered;
        record(r,p,'pending',rows.length===1?'amount':'multiple_debits',0,r.cents-covered,line);
      }
    }
  }
  const mark=db.raw.prepare('UPDATE placements SET recon_hold=? WHERE id=?');
  for (const p of placements) {
    const hold=Number(holds.has(p.id));
    if (hold!==p.recon_hold) mark.run(hold,p.id);
    p.recon_hold=hold;
  }
  return changes;
}

function report(db,market,goal) {
  return db.raw.prepare(`SELECT id,source,reference,payee,kind,currency,minor,cents,paid,service,order_ref,state,
    related,reason,slot,delta,suspense,note FROM cash_payments WHERE market=? AND goal=?
    ORDER BY (state='pending') DESC,id DESC`).all(market,goal);
}
module.exports={ingest,setPayee,resolve,reconcile,report};
