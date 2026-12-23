const test=require('node:test');
const assert=require('node:assert/strict');
const {startTestApp,testConfig,fakeYouTube,fakeLlm,promptKind}=require('./helpers');
const agent=require('../agent');

test('a failed scoring stage resumes from saved search and contacts and scores only unfinished creators',async t=>{
  const llm=fakeLlm(args=>promptKind(args)==='review' ? JSON.stringify({score:80,reasons:['fit'],risks:[]}) :
    JSON.stringify({subject:'An invitation',body:'Hi there, I appreciate the work you put into your channel. We represent an app where users complete small tasks and earn real money. We would like to discuss a promotional video with our download link in the description. Please reply if you are interested, and we would be happy to share product information and discuss the details.',whatsapp:''}));
  const youtube=fakeYouTube(['a','b'].map(id=>({id,title:id,country:'PK',description:'Business '+id+'@creator.test',
    uploads:[{title:'App guide'}]})));
  const app=await startTestApp({overrides:{llm,youtube}});
  t.after(()=>app.close());
  const {db}=app.deps;
  await agent.saveAgentSettings(db,{market:'PK',keywords:['apps'],max_new:5,keyword_agent_enabled:false});
  const review=app.deps.reviewChannels;
  app.deps.reviewChannels=async(rows,options)=>{await review(rows.slice(0,1),options);throw Error('crashed during scoring');};
  const first=await agent.startRun(app.deps);
  await app.deps.tasks.idle();
  const saved=db.raw.prepare('SELECT * FROM agent_runs WHERE id=?').get(first.id);
  assert.equal(saved.status,'error');
  const searchCalls=youtube.calls.search;
  const contactCalls=youtube.calls.playlistItems;
  assert.equal(llm.calls.filter(call=>call.purpose==='score').length,1);
  // A second interruption after the remaining score was persisted must
  // still reuse both completed scores on the next recovery.
  const res=await app.call('POST','/agent/runs/'+first.id+'/resume',{});
  assert.equal(res.status,200,JSON.stringify(res.body));
  await app.deps.tasks.idle();
  assert.equal(db.raw.prepare('SELECT status FROM agent_runs WHERE id=?').get(first.id).status,'error');
  app.deps.reviewChannels=review;
  await app.call('POST','/agent/runs/'+first.id+'/resume',{});
  await app.deps.tasks.idle();
  assert.equal(youtube.calls.search,searchCalls);
  assert.equal(youtube.calls.playlistItems,contactCalls);
  assert.equal(llm.calls.filter(call=>call.purpose==='score').length,2);
  const done=db.raw.prepare('SELECT * FROM agent_runs WHERE id=?').get(first.id);
  assert.equal(done.status,'done',done.error);
  assert.equal(JSON.parse(done.recovery).state,'checked');
  const reject=await app.call('POST','/agent/runs/'+first.id+'/resume',{});
  assert.equal(reject.status,409);
});

test('service startup resumes a checkpointed interrupted run even when daily scheduling is disabled',async t=>{
  const app=await startTestApp();
  t.after(()=>app.close());
  const {db}=app.deps;
  const steps=require('../kol-agent').newStepLog();
  for (const step of steps) step.status='done';
  const now=new Date().toISOString();
  const snapshot={settings:{market:'PK',keywords:[],max_new:5},ctx:{}};
  db.raw.prepare(`INSERT INTO agent_runs(id,status,trigger_type,market,keywords,max_new,steps,checkpoint,created_at)
    VALUES('interrupted','running','manual','PK','[]',5,?,?,?)`).run(JSON.stringify(steps),JSON.stringify(snapshot),now);
  const stop=agent.startScheduler(app.deps);
  t.after(stop);
  for (let attempt=0;attempt<100;attempt++) {
    await new Promise(resolve=>setTimeout(resolve,10));
    if (db.raw.prepare("SELECT status FROM agent_runs WHERE id='interrupted'").get().status==='done') break;
  }
  assert.equal(db.raw.prepare("SELECT status FROM agent_runs WHERE id='interrupted'").get().status,'done');
  assert.equal(JSON.parse(db.raw.prepare("SELECT recovery FROM agent_runs WHERE id='interrupted'").get().recovery).state,'checked');
});

test('recovery checks the original sending mailbox and confirms only matched submissions',async t=>{
  const app=await startTestApp({config:testConfig({smtp:{host:'smtp.gmail.com',user:'sender@example.test',pass:'mock'}})});
  t.after(()=>app.close());
  const {db}=app.deps;
  const at=new Date(Date.now()-3600000).toISOString();
  for (const id of ['matched','unknown']) {
    db.raw.prepare("INSERT INTO channels(id,name,url,country,created_at) VALUES(?,?,?,'PK',?)").run(id,id,id,at);
    db.raw.prepare(`INSERT INTO emails(id,channel_id,to_email,subject,body,status,sender_key,last_attempt_at,created_at)
      VALUES(?,?,?,'Hello','An invitation','sending','env',?,?)`).run(id,id,id+'@creator.test',at,at);
  }
  app.deps.openInbox=async account=>{
    assert.equal(account.user,'sender@example.test');
    return {findSent:async rows=>[{row:rows.find(row=>row.id==='matched'),messageId:'<receipt@example.test>'}],close:async()=>{}};
  };
  const result=await require('../run-recovery').checkSent(app.deps);
  assert.deepEqual([result.confirmed,result.pending],[1,1]);
  assert.equal(db.raw.prepare("SELECT status FROM emails WHERE id='matched'").get().status,'sent');
  assert.equal(db.raw.prepare("SELECT status FROM emails WHERE id='unknown'").get().status,'needs_check');
});
