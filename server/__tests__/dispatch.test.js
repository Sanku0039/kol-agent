const test=require('node:test');
const assert=require('node:assert/strict');
const {openDb}=require('../db');
const {startTestApp,fakeYouTube,fakeLlm}=require('./helpers');
const {measure}=require('../../scripts/dispatch-load');
const {createStageQueue}=require('../stage-queue');
const {createQuota}=require('../youtube-quota');
const {createLlm,costUsd}=require('../llm');
const {testConfig}=require('./helpers');

test('ten market dispatch respects worker capacity and completes persistent jobs without duplicate execution',async()=>{
  const result=await measure(4,100,2);
  assert.equal(result.completed,100);
  assert.equal(result.failures,0);
  assert.equal(result.peak,4);
});

test('a completed stage result survives worker replacement and an independent transaction rollback',async t=>{
  const db=openDb(':memory:');t.after(()=>db.close());
  db.raw.prepare("INSERT INTO agent_runs(id,status,market,steps,created_at) VALUES('r','done','PK','[]','2026')").run();
  const first=createStageQueue(db);
  let calls=0;
  await first.run('r','PK','score',async()=>{calls++;return {count:7};});
  const result=await createStageQueue(db).run('r','PK','score',async()=>{calls++;return {count:9};});
  assert.equal(calls,1);assert.equal(result.count,7);
  const operations=await Promise.allSettled([
    db.transaction(async tx=>{await tx.exec("INSERT INTO settings VALUES('rollback','1',NULL)");await Promise.resolve();throw Error('rollback');}),
    db.transaction(async tx=>{await tx.exec("INSERT INTO settings VALUES('commit','1',NULL)");})
  ]);
  assert.equal(operations[0].status,'rejected');
  assert.ok(await db.queryOne("SELECT 1 FROM settings WHERE key='commit'"));
  assert.equal(await db.queryOne("SELECT 1 FROM settings WHERE key='rollback'"),null);
});

test('concurrent quota reservations share a market allowance before network I/O',async t=>{
  const db=openDb(':memory:');t.after(()=>db.close());
  const one=createQuota({db,dailyLimit:6});
  const two=createQuota({db,dailyLimit:6});
  const results=await Promise.allSettled(Array.from({length:8},(_,index)=>(index%2?one:two)
    .tagged({market:'PK'},()=> (index%2?one:two).reserve('channels'))));
  assert.equal(results.filter(row=>row.status==='fulfilled').length,2);
  assert.equal(one.status().used,2);
});

test('different markets can run together while the same market remains exclusive',async t=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const youtube=fakeYouTube([]);
  const original=youtube.searchPage;
  youtube.searchPage=async args=>{await gate;return original(args);};
  const app=await startTestApp({overrides:{youtube,llm:fakeLlm(()=>JSON.stringify({score:80}))}});
  t.after(()=>app.close());
  await app.call('PUT','/agent/settings',{market:'PK',keyword_agent_enabled:false});
  const pk=await app.call('POST','/agent/runs',{market:'PK'});
  const india=await app.call('POST','/agent/runs',{market:'IN'});
  const repeated=await app.call('POST','/agent/runs',{market:'PK'});
  assert.equal(pk.status,200);assert.equal(india.status,200);assert.equal(repeated.status,409);
  release();
  await app.deps.tasks.idle();
  const view=await app.call('GET','/agent/dispatch');
  assert.ok(view.body.jobs.length);
});

test('in-flight model calls reserve a shared monthly budget across clients',async t=>{
  const db=openDb(':memory:');t.after(()=>db.close());
  const config=testConfig();
  const body={model:config.llm.model,messages:[{role:'user',content:'hello'}],max_tokens:800,temperature:0};
  config.llm.monthlyCapUsd=3*costUsd(config.llm.model,Buffer.byteLength(JSON.stringify(body))+1024,800);
  let release,calls=0;
  const gate=new Promise(resolve=>{release=resolve;});
  const fetchImpl=async()=>{
    calls++;await gate;
    return {ok:true,text:async()=>JSON.stringify({choices:[{message:{content:'ok'}}],usage:{prompt_tokens:10,completion_tokens:5}})};
  };
  const a=createLlm({config,db,fetchImpl});
  const b=createLlm({config,db,fetchImpl});
  const pending=[a.complete({messages:body.messages,cache:false}),b.complete({messages:body.messages,cache:false})];
  const results=Promise.allSettled(pending);
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(calls,1);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM llm_reservations').get().n,1);
  release();
  assert.equal((await results).filter(row=>row.status==='fulfilled').length,1);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM llm_reservations').get().n,0);
});

test('two send workers share account claim limits',async t=>{
  const app=await startTestApp();
  t.after(()=>app.close());
  const {db}=app.deps;
  await require('../outreach').saveOutreachSettings(db,{daily_cap:1,send_markets:['PK']});
  const now=new Date();
  for(const id of ['one','two']) {
    db.raw.prepare("INSERT INTO channels(id,name,url,country,created_at) VALUES(?,?,?,'PK',?)").run(id,id,id,now.toISOString());
    db.raw.prepare(`INSERT INTO emails(id,channel_id,to_email,status,sender_key,scheduled_at,created_at)
      VALUES(?,?,?,'scheduled','env',?,?)`).run(id,id,id+'@example.test',now.toISOString(),now.toISOString());
  }
  let sends=0;
  const deps={...app.deps,mailer:{send:async()=>{sends++;await new Promise(resolve=>setTimeout(resolve,10));return {messageId:'<mock>'};}}};
  await Promise.all([require('../send-queue').processDue(deps,{now}),require('../send-queue').processDue(deps,{now})]);
  assert.equal(sends,1);
});

test('queued work keeps its originating market context when another market wakes a worker',async t=>{
  const db=openDb(':memory:');t.after(()=>db.close());
  const {AsyncLocalStorage}=require('node:async_hooks');
  const context=new AsyncLocalStorage();
  for(const id of ['p','i'])db.raw.prepare("INSERT INTO agent_runs(id,status,market,steps,created_at) VALUES(?,'done',?,'[]','2026')")
    .run(id,id==='p'?'PK':'IN');
  const queue=createStageQueue(db);
  const results=await Promise.all(['PK','IN'].map((market,index)=>context.run(market,()=>
    queue.run(index?'i':'p',market,'score',async()=>{
      await new Promise(resolve=>setTimeout(resolve,2));
      return {market:context.getStore()};
    }))));
  assert.deepEqual(results.map(row=>row.market),['PK','IN']);
});

test('market allocation learns from independent mature creators and retains exploration capacity',t=>{
  const db=openDb(':memory:');t.after(()=>db.close());
  for(const market of ['PK','IN'])for(let index=0;index<20;index++) {
    const id=market+index;
    db.raw.prepare("INSERT INTO channels(id,url,name,country,created_at) VALUES(?,?,?,?,'2020')").run(id,id,id,market);
    db.raw.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,quote,snapshot,signed_at,due_at,cost,users,settled_at)
      VALUES(?,?,?,'P2','growth',1000,'{}','2020-01-01','2020-01-29',1000,?,'2020-02-01')`)
      .run(id,id,market,market==='PK'?100:10);
  }
  const allocation=require('../dispatch').allocation(db);
  assert.ok(allocation.find(row=>row.market==='PK').share>allocation.find(row=>row.market==='IN').share);
  assert.ok(allocation.every(row=>row.share>=1/6));
  assert.ok(Math.abs(allocation.reduce((sum,row)=>sum+row.share,0)-1)<1e-9);
});
