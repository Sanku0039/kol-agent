const test=require('node:test');
const assert=require('node:assert/strict');
const {startTestApp}=require('./helpers');
const deals=require('../deals');
const policy=require('../cost-policy');
const {xlsxFromRows}=require('../xlsx-write');
const DAY=86400000;

async function setup(t) {
  const app=await startTestApp();
  t.after(()=>app.close());
  const db=app.deps.db;
  const start=Date.now()-29*DAY;
  const date=i=>new Date(start+i*DAY).toISOString();
  const day=i=>date(i).slice(0,10);
  db.raw.prepare("INSERT INTO fx_rates(currency,effective_date,rate,created_at) VALUES('PKR',?,50,?)").run(day(0),date(0));
  for (const id of ['creator','peer']) {
    db.raw.prepare("INSERT INTO channels(id,url,name,country,created_at) VALUES(?,?,?,'PK',?)").run(id,id,id,date(0));
  }
  const deal=(await deals.createDeal(db,{channelId:'creator',appId:'APP123',dealDate:day(0),prepay:100})).id;
  db.raw.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,quote,snapshot,signed_at,due_at,deal_id)
    VALUES('order','creator','PK','P1','growth',1000,'{}',?,?,?)`).run(date(0),date(28),deal);
  const post=(action,body={})=>app.call('POST','/decisions/PK',{goal:'growth',action,...body});
  async function ok(action,body={}) {
    const res=await post(action,body);
    assert.equal(res.status,200,JSON.stringify(res.body));
  }
  async function weekly(records) {
    const content=records.map(([i,amount,users])=>{
      const d=new Date(date(i));
      return (d.getUTCMonth()+1)+'.'+d.getUTCDate()+'——'+amount+'（'+users+'people+1share earning）';
    }).join('\n');
    return deals.importWeekly(db,{fileName:'weeks.xlsx',apply:true,buffer:xlsxFromRows([['APP ID','weekly'],['APP123',content]])});
  }
  const placement=()=>db.raw.prepare("SELECT * FROM placements WHERE id='order'").get();
  const payment=reference=>db.raw.prepare('SELECT * FROM cash_payments WHERE reference=?').get(reference);
  const debit=(reference,over={})=>({source:'bank-a',reference,payee:'beneficiary-1',placement_id:'order',
    kind:'weekly',currency:'PKR',minor:20000,paid:day(16),...over});
  await ok('payment_payee',{id:'order',payee:'beneficiary-1'});
  await weekly([[7,100,40],[14,200,65]]);
  return {db,app,ok,post,weekly,day,placement,payment,debit,deal};
}

test('weekly replay, revision history and delayed payouts preserve one cumulative result and one expense',async t=>{
  const {db,app,ok,weekly,day,placement,payment,debit,deal}=await setup(t);
  const history=()=>app.call('GET','/decisions/PK/placements/order/weekly-history');
  const original=[[7,100,40],[14,200,65]];
  await weekly(original);
  assert.equal(JSON.parse(placement().feedback).periods.at(-1).new_users,25);
  assert.equal((await history()).body.length,1);
  await ok('payment_import',{items:[debit('cross-week')]});
  assert.equal(payment('cross-week').state,'matched');
  assert.equal(placement().accrued,800);
  const extra=debit('extra',{kind:'revenue',minor:500000,service:day(21),paid:day(22)});
  await Promise.all([ok('payment_import',{items:[extra]}),ok('payment_import',{items:[extra]})]);
  assert.equal(placement().accrued,10800);
  assert.equal(payment('extra').state,'extra');
  await weekly([...original,[21,5000,80]]);
  assert.equal(payment('extra').state,'matched');
  assert.equal(placement().cash_delta,0);
  await ok('settle',{id:'order',deal_id:deal,confirmed:true});
  assert.equal(placement().cost,10800);
  await weekly([[7,100,40],[14,200,65],[21,5000,85]]);
  assert.equal(placement().users,85);
  await weekly([...original,[21,5000,80]]);
  assert.equal(placement().users,85);
  const versions=(await history()).body;
  assert.equal(versions.length,3);
  assert.equal(versions[0].before.at(-1).users_cumulative,80);
  assert.equal(versions[0].after.at(-1).users_cumulative,85);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM cash_payments').get().n,2);
});

test('unexplained difference fences one creator, retains growth, deduplicates the Lark alert and reconciles the actual fee',async t=>{
  const {db,ok,post,day,placement,payment,debit,deal}=await setup(t);
  const r=debit('difference',{minor:30000,service:day(14)});
  await ok('payment_import',{items:[r,r]});
  const issue=payment('difference');
  assert.equal(issue.suspense,200);
  assert.equal(placement().recon_hold,1);
  assert.equal(JSON.parse(placement().feedback).periods.at(-1).users,65);
  assert.equal((await post('settle',{id:'order',deal_id:deal,confirmed:true})).body.code,'RECON_HOLD');
  assert.equal(policy.gateFor(db,'PK')('creator','P1'),'reconciliation');
  assert.equal(policy.gateFor(db,'PK')('peer','P1'),null);
  await policy.cycle(db,'PK');
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM policy_notices WHERE event LIKE 'payment:%'").get().n,1);
  assert.equal((await post('payment_import',{items:[debit('other'),{...r,minor:1}]})).body.code,'PAYMENT_CONFLICT');
  assert.equal(payment('other'),undefined);
  await ok('payment_resolve',{id:issue.id,placement_id:'order',decision:'replace',note:'Checked receipt against weekly invoice'});
  assert.equal(placement().recon_hold,0);
  assert.equal(payment('difference').suspense,0);
  await ok('settle',{id:'order',deal_id:deal,confirmed:true});
  assert.equal(placement().cost,1000);
  assert.equal(placement().users,65);
});

test('an unassigned debit consumes budget and loss headroom once, without guessing an owner',async t=>{
  const {db,ok,payment,debit,placement}=await setup(t);
  await ok('limits',{monthly_cap:60000,unit_limit:1000,min_creators:3});
  await ok('loss_limits',{cap:20000,buffer:2000,stage:'growth',competition:'normal',minimum:5});
  const before=require('../loss-budget').report(db,'PK','growth').available;
  const r=debit('unknown',{currency:'CNY',minor:10000,paid:new Date().toISOString().slice(0,10),payee:'unknown',placement_id:null});
  await ok('payment_import',{items:[r]});
  await ok('payment_import',{items:[r]});
  assert.equal(policy.budget(db,'PK','growth').unassigned,10000);
  const loss=require('../loss-budget').report(db,'PK','growth');
  assert.equal(loss.unassigned,10000);
  assert.equal(loss.available,before-10000);
  assert.equal(placement().recon_hold,0);
  assert.equal(payment('unknown').related,null);
  await ok('payment_resolve',{id:payment('unknown').id,placement_id:'order',decision:'extra',note:'Independent extra payout confirmed'});
  assert.equal(policy.budget(db,'PK','growth').unassigned,0);
  assert.equal(placement().accrued,10800);
});

test('activation and revenue payments can jointly cover one weekly bill at the payment-date rate',async t=>{
  const {db,ok,day,debit,payment,placement}=await setup(t);
  db.raw.prepare("INSERT INTO fx_rates(currency,effective_date,rate,created_at) VALUES('PKR',?,40,?)").run(day(16),day(16));
  await ok('payment_import',{items:[
    debit('users',{kind:'activation',minor:12000,service:day(14)}),
    debit('share',{kind:'revenue',minor:8000,service:day(14)})
  ]});
  assert.equal(payment('users').state,'matched');
  assert.equal(payment('share').state,'matched');
  assert.equal(placement().cash_delta,100);
  assert.equal(placement().accrued,900);
});
