const test=require('node:test');
const assert=require('node:assert/strict');
const {startTestApp,testConfig}=require('./helpers');
const {blocked}=require('../eligibility');
const loss=require('../loss-budget');
const rule={cap:10000,buffer:2000,minimum:5,stage:'growth',competition:'normal'};
const forecast={quote:6000,reward:1000,expected_users:2,unit_value:1000};

function seed(db,id,score=85) {
  db.raw.prepare(`INSERT INTO channels(id,url,name,rule_score,country,created_at,found_keyword,manual_email)
    VALUES(?,?,?,?,'PK','2025','alpha',?)`).run(id,id,id,100-score,id+'@test.local');
  db.raw.prepare("INSERT INTO scores(channel_id,status,score) VALUES(?,'done',?)").run(id,score);
}

async function setup(t) {
  const negotiator={email:'neg@example.test',password:'separate'};
  const app=await startTestApp({config:testConfig({negotiator})});
  t.after(()=>app.close());
  const {db}=app.deps;
  const post=async(action,b={},status=200)=>{
    const r=await app.call('POST','/decisions/PK',{action,goal:'growth',...b});
    assert.equal(r.status,status,JSON.stringify(r.body));
    return r.body;
  };
  const read=async()=>{
    const r=await app.call('GET','/decisions/PK');
    assert.equal(r.status,200,r.body.error);
    return r.body;
  };
  const sign=async(id,b,status)=>{
    const d=await read();
    const c=d.creators.find(r=>r.id===id);
    return post('commit',{id,fingerprint:c.fingerprint,version:c.version,batch_id:d.batch?.id,confirmed:true,...b},status);
  };
  const settle=async(channel,cost,contribution,users=5)=>{
    const {id}=db.raw.prepare('SELECT id FROM placements WHERE channel_id=? AND settled_at IS NULL').get(channel);
    db.raw.prepare("UPDATE placements SET signed_at='2020-01-01',due_at='2020-01-29' WHERE id=?").run(id);
    return post('settle',{id,cost,users,contribution,confirmed:true});
  };
  return {app,db,post,read,sign,settle,negotiator};
}

test('blind desk isolates scores, random queue, manual prices, follow-ups and second round outcomes',async t=>{
  const {app,db,post,read,sign,settle,negotiator}=await setup(t);
  const {body:{token}}=await app.call('POST','/auth/login',negotiator,{auth:false});
  assert.ok(token);
  const desk=async(body,status=200,path='/blind/PK')=>{
    const res=await fetch(app.base+path,{method:body?'POST':'GET',body:JSON.stringify(body),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});
    const data=await res.json();
    assert.equal(res.status,status,JSON.stringify(data));
    return data;
  };
  assert.equal((await desk(undefined,200,'/auth/me')).user.role,'negotiator');
  await desk(undefined,403,'/decisions/PK');
  await desk({action:'loss_limits'},403,'/decisions/PK');
  assert.equal((await app.call('GET','/blind/PK')).status,403);
  await post('limits',{monthly_cap:100000,unit_limit:1000,min_creators:3});
  await post('tracks',{tracks:[{id:'core',terms:['alpha','bravo','charlie']},{id:'games',terms:['players','play apps','gaming'],manual:true}]});
  seed(db,'high',85);
  seed(db,'middle',56);
  const study={track:'core',design:'blind',size:1,terms:'R1',followups:1};
  await post('track_sample',study,400);
  assert.equal((await read()).blind.cases.length,0);
  seed(db,'low',35);
  await post('track_sample',study);
  const d=await read();
  const cohort=d.blind.cases[0].cohort;
  assert.deepEqual(d.blind.cases.map(r=>r.tier).sort(),['P1','P2','P3']);
  assert.equal((await desk()).items.length,0);
  for (const c of d.creators) await post('review',{id:c.id,fingerprint:c.fingerprint,decision:'approve',note:'checked'});
  await post('open',{cap:20000,limit_cost:1000});
  assert.equal(blocked(db,'high'),'blind');
  assert.equal((await sign('high',{quote:500},400)).code,'NEGOTIATION');
  for(let i=0;i<3;i++) {
    const {items}=await desk();
    assert.equal(items.length,1);
    const [c]=items;
    assert.deepEqual(Object.keys(c).sort(),'id name youtube email terms weeks round state limit done first_offer asking'.split(' ').sort());
    const offer={...c,action:'contact',offer:500+i*100};
    await desk(offer);
    await desk(offer,409);
    await desk({id:c.id,round:1,state:'open',done:0,action:'silent',reason:'none'},400);
    const open={id:c.id,round:1,state:'open',done:0};
    if(c.name==='high') await desk({...open,action:'price',reason:'gap',asking:1400});
    else if(c.name==='middle') await desk({...open,action:'agreed',agreed:700});
    else await desk({...open,action:'optout',reason:'requested'});
    if (!i) await post('second_round',{cohort},400);
  }
  await post('second_round',{cohort});
  const [c]=(await desk()).items;
  assert.equal(c.name,'high');
  assert.equal(c.round,2);
  await desk({...c,action:'contact',offer:1100});
  await desk({...c,state:'open',action:'follow'});
  await desk({...c,state:'open',action:'agreed',done:1,agreed:1200});
  assert.equal((await sign('high',{quote:1100},400)).code,'NEGOTIATION');
  await post('loss_limits',{...rule,cap:3500});
  const page=await read();
  const offers=['middle','high'].map(id=>{
    const c=page.creators.find(r=>r.id===id);
    return {id,version:c.version,fingerprint:c.fingerprint,quote:id==='high'?1200:700,reward:200,
      expected_users:id==='high'?200:50,unit_value:0};
  });
  const allocation={cohort,offers,batch_id:page.batch.id,confirmed:true};
  await post('allocate_blind',{...allocation,offers:[offers[0],offers[0]]},400);
  await post('allocate_blind',allocation);
  assert.deepEqual((await read()).placements.map(p=>p.channel_id),['high']);
  assert.equal((await read()).batch.committed,1400);
  await post('loss_limits',rule);
  await sign('middle',{quote:700,reward:200,expected_users:50,unit_value:0});
  await settle('high',1800,1700,200);
  await settle('middle',900,0,0);
  db.raw.prepare("UPDATE scores SET score=22 WHERE channel_id='high'").run();
  const result=await read();
  const by=(tier,round)=>result.blind.groups.find(r=>r.tier===tier && r.round===round);
  assert.equal(result.strategy.trials.find(r=>r.arm==='blind').contacted,3);
  assert.equal(by('P1',1).obstacles.price,1);
  assert.equal(by('P1',1).settled,0);
  assert.equal(by('P1',2).results,200);
  assert.equal(by('P2',1).cost,900);
  assert.equal(by('P2',1).results,0);
  assert.equal(result.placements.find(p=>p.channel_id==='high').tier,'P1');
  assert.equal(blocked(db,'low'),'rejected');
  assert.ok(blocked(db,'high'));
});

test('loss ceiling ring-fences contingency, counts rewards and halts new exposure only once',async t=>{
  const {app,db,post,read,sign,settle}=await setup(t);
  for (const id of ['one','two','three']) seed(db,id);
  await post('loss_limits',{...rule,buffer:rule.cap},400);
  await post('loss_limits',rule);
  const report=async()=> (await read()).policy.loss;
  const preview=await app.call('POST','/decisions/PK/estimate',{goal:'growth',id:'one',...forecast});
  assert.equal(preview.body.reserved,5000);
  await sign('one',{quote:6000},400);
  await sign('one',forecast);
  assert.equal((await report()).available,3000);
  assert.equal((await sign('two',{...forecast,quote:4001},400)).code,'LOSS_CAP');
  await settle('one',7500,1000);
  const s=await report();
  assert.deepEqual([s.realized,s.pending,s.buffer_used,s.available],[6500,0,1500,3000]);
  await sign('two',{...forecast,quote:4000});
  assert.equal(blocked(db,'three'),'loss_cap');
  assert.equal((await report()).over,false);
  await settle('two',5000,0);
  assert.equal((await report()).used,11500);
  assert.equal((await report()).over,true);
  const now=new Date();
  db.raw.prepare(`INSERT INTO emails(id,channel_id,to_email,subject,body,status,sender_key,scheduled_at,created_at)
    VALUES('q','three','three@example.test','test','test','scheduled','env',?,?)`).run(now.toISOString(),now.toISOString());
  let attempts=0;
  const queue=await require('../send-queue').processDue({db,mailer:{send:async()=>{attempts++;}}},{now});
  assert.deepEqual([attempts,queue.held],[0,1]);
  assert.deepEqual(db.raw.prepare("SELECT status,error FROM emails WHERE id='q'").get(),{status:'draft',error:'loss_cap'});
  await require('../cost-policy').cycle(db,'PK');
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM policy_notices WHERE level='critical'").get().n,1);
  const delivered=[];
  await require('../policy-notices').flush({db,config:{lark:{enabled:true,appId:'test',appSecret:'test',openId:'owner'}},
    larkRequest:async (url,options)=>{
      if(url.includes('im/v1')) delivered.push(JSON.parse(options.body));
      return {ok:true,json:async()=>({code:0,tenant_access_token:'mock'})};
    }});
  assert.equal(delivered[0].receive_id,'owner');
  assert.match(delivered[0].content,/亏损预算超限/);
  const {id}=(await read()).policy.holds.find(h=>h.scope==='loss');
  await post('resume_cost',{id,note:'reviewed'},400);
  await post('loss_limits',{...rule,cap:15000});
  assert.equal(blocked(db,'three'),'loss_cap');
  await post('resume_cost',{id,note:'new budget'});
  assert.equal(blocked(db,'three'),null);
  assert.equal((await report()).available,3500);
});

test('weekly calibration uses independent peers, delay and errors at the same horizon',async t=>{
  const {db,post,sign}=await setup(t);
  const limits={...rule,market:'PK',goal:'growth',cap:200000,stage:'launch'};
  await post('loss_limits',limits);
  const p={channel_id:'new',tier:'P1',weeks:4,track:null,quote:10000,users:10,unit_value:500};
  const period={week:1,cost:6000,users:3};
  const history={n:5,curve:[{week:1,share:0.5}]};
  assert.equal(loss.forecast(db,limits,p,period,history).reserved,5000);
  for(let i=0;i<5;i++) {
    const id='past'+i;
    seed(db,id);
    db.raw.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,quote,snapshot,signed_at,due_at,cost,contribution,settled_at)
      VALUES(?,?,'PK','P1','growth',10000,'{}','2020-01-01','2020-01-29',10000,?,'2020-02-01')`).run(id,id,i===4?4000:7000);
    db.raw.prepare("INSERT INTO loss_forecasts VALUES(?,1,'2020-01-08',5000,5000,?)").run(id,JSON.stringify(p));
  }
  const f=loss.forecast(db,limits,p,period,history);
  assert.deepEqual([f.data.n,f.data.underestimated,f.data.users_at_forecast,f.base,f.reserved],[5,1,6,7000,5250]);
  assert.equal(loss.forecast(db,{...limits,stage:'mature'},p,period,history).reserved,8000);
  assert.equal(loss.forecast(db,limits,{...p,channel_id:'past1'},period,history).reserved,5000);
  assert.equal(loss.forecast(db,limits,{...p,tier:'P2'},period,history).data.n,0);
  seed(db,'new');
  await sign('new',{quote:10000,reward:0,expected_users:10,unit_value:500});
  const row=db.raw.prepare("SELECT * FROM placements WHERE channel_id='new'").get();
  row.feedback=JSON.stringify({periods:[period],history});
  loss.refresh(db,'PK','growth',[row]);
  loss.refresh(db,'PK','growth',[row]);
  const records=db.raw.prepare('SELECT week,reserved FROM loss_forecasts WHERE placement_id=? ORDER BY week').all(row.id);
  assert.deepEqual(records,[{week:0,reserved:5000},{week:1,reserved:5250}]);
});

test('existing commitments are included on activation and missing contribution counts as full cost',async t=>{
  const {db,post,sign,settle}=await setup(t);
  seed(db,'old');
  await sign('old',{quote:4500});
  await post('loss_limits',rule);
  assert.equal(loss.report(db,'PK','growth').pending,4500);
  assert.equal(loss.report(db,'PK','reach'),null);
  await settle('old',5100,null);
  const s=loss.report(db,'PK','growth');
  assert.deepEqual([s.missing,s.realized,s.buffer_used,s.pending],[1,5100,600,0]);
});
