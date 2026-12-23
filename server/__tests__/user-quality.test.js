const test=require('node:test');
const assert=require('node:assert/strict');
const {startTestApp}=require('./helpers');
const quality=require('../user-quality');

async function setup(t) {
  const app=await startTestApp();
  t.after(()=>app.close());
  const {db}=app.deps;
  function add(channel,index,retained=50,repeat=60,contribution=20000,tier='P1',year=2020,market='PK') {
    if(!db.raw.prepare('SELECT 1 FROM channels WHERE id=?').get(channel)) {
      db.raw.prepare("INSERT INTO channels(id,name,url,country,manual_email,created_at) VALUES(?,?,?,?,?,'2020')")
        .run(channel,channel,channel,market,channel+'@example.test');
      db.raw.prepare("INSERT INTO scores(channel_id,status,score) VALUES(?,'done',?)").run(channel,tier==='P1'?85:55);
    }
    const id=channel+'-'+index;
    const start=new Date(Date.UTC(year,index,1)).toISOString();
    const due=new Date(Date.parse(start)+28*86400000).toISOString();
    const settled=new Date(Date.parse(due)+1).toISOString();
    db.raw.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,quote,snapshot,signed_at,due_at,cost,users,contribution,settled_at)
      VALUES(?,?,?,?,'growth',10000,'{}',?,?,10000,100,?,?)`).run(id,channel,market,tier,start,due,contribution,settled);
    const data={placement_id:id,as_of:new Date(Date.parse(due)+7*86400000).toISOString().slice(0,10),
      activated:100,eligible7:100,retained7:retained,repeat_users:repeat,source:'app-weekly'};
    return {id,data};
  }
  const post=async items=>app.call('POST','/decisions/PK/quality',{items});
  return {app,db,add,post};
}

test('quality imports are atomic and idempotent, preserve correction history, and keep immature users out of the denominator',async t=>{
  const {db,add,post}=await setup(t);
  const {data}=add('one',0);
  assert.equal((await post([data,{...data,retained7:101}])).status,400);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM quality_samples').get().n,0);
  const partial={...data,eligible7:20,retained7:10};
  assert.equal((await post([partial])).body.inserted,1);
  assert.equal((await post([partial])).body.inserted,0);
  const view=quality.reader(db,'PK');
  assert.equal(view.observations[0].retention,0.5);
  assert.equal(view.observations[0].mature,false);
  assert.equal((await post([data])).body.inserted,1);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM quality_samples').get().n,2);
  assert.equal(quality.reader(db,'PK').observations[0].mature,true);
  assert.equal((await post([{...data,as_of:'2099-01-01'}])).status,400);
});

test('growth decisions reduce persistent weak repeat placements and recover after two strong settlements',async t=>{
  const {app,db,add,post}=await setup(t);
  const observations=[];
  for(let index=0;index<5;index++)observations.push(add('peer'+index,0).data);
  for(let index=0;index<3;index++)observations.push(add('creator',index,10,10,10000).data);
  await post(observations);
  assert.equal(quality.reader(db,'PK').evaluate('creator','P1').mode,'explore');
  await app.call('POST','/decisions/PK',{goal:'growth',action:'quality_rules',stage:'growth',minimum:5});
  let view=quality.reader(db,'PK').evaluate('creator','P1');
  assert.equal(view.mode,'reduced');
  assert.equal(view.cap,2500);
  assert.equal(quality.reader(db,'PK').evaluate('creator','P2').mode,'insufficient');
  const page=(await app.call('GET','/decisions/PK')).body;
  const c=page.creators.find(row=>row.id==='creator');
  const body={goal:'growth',action:'commit',id:c.id,version:c.version,fingerprint:c.fingerprint,confirmed:true,quote:2501};
  assert.equal((await app.call('POST','/decisions/PK',body)).body.code,'QUALITY_CAP');
  assert.equal((await app.call('POST','/decisions/PK',{...body,quote:2500})).status,200);
  const snapshot=JSON.parse(db.raw.prepare("SELECT snapshot FROM placements WHERE channel_id='creator' AND settled_at IS NULL").get().snapshot);
  assert.equal(snapshot.user_quality.cap,2500);
  await post([add('creator',3,80,80,30000,'P1',2021).data]);
  assert.equal(quality.reader(db,'PK').evaluate('creator','P1').mode,'reduced');
  await post([add('creator',4,80,80,30000,'P1',2021).data]);
  assert.equal(quality.reader(db,'PK').evaluate('creator','P1').mode,'normal');
});

test('a decline across comparable tiers flags product health and prevents blaming individual creators',async t=>{
  const {app,db,add,post}=await setup(t);
  const observations=[];
  for(const tier of ['P1','P2']) {
    for(let index=0;index<5;index++) {
      observations.push(add(tier+'old'+index,0,80,80,20000,tier,2020).data);
      observations.push(add(tier+'new'+index,0,10,10,20000,tier,2021).data);
    }
  }
  await app.call('POST','/decisions/PK',{goal:'growth',action:'quality_rules',stage:'mature',minimum:5});
  await post(observations);
  assert.equal(quality.reader(db,'PK').product.suspected,true);
  assert.equal(quality.reader(db,'PK').evaluate('P1new0','P1').mode,'check_product');
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM policy_notices WHERE event LIKE 'quality-product:%'").get().n,1);
  await post(observations);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM policy_notices WHERE event LIKE 'quality-product:%'").get().n,1);
  db.raw.prepare('UPDATE placements SET contribution=NULL').run();
  assert.equal(quality.reader(db,'PK').product.suspected,true,'product retention trends do not require revenue data');
});
