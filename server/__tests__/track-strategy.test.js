const test = require('node:test');
const assert = require('node:assert/strict');
const {startTestApp,fakeYouTube,fakeLlm} = require('./helpers');
const strategy = require('../track-strategy');
const day = 86400000;
test('transfer requires multiple robust source settlements, never copies foreign scores or addresses, and adjusts the shared pool',async t=>{
  const {db,post,read,app,llm}=await setup(t);
  await post('limits',limits,200,'IN');
  const foreignTracks=tracks.map(o=>o.id==='study'?{...o,terms:['hindi lessons']}:o);
  await post('tracks',{tracks:foreignTracks},200,'IN');
  for(let i=0;i<3;i++) {
    seed(db,'ind'+i,55,'hindi lessons','IN');
    result(db,'ind'+i,'IN','study','hindi lessons',i===0?500:0);
  }
  assert.deepEqual((await read()).strategy.foreign,[]);
  db.raw.prepare("UPDATE placements SET users=10 WHERE market='IN'").run();
  for(let i=0;i<3;i++) {
    for(const [id,word,n] of [['games','players',10],['study','learn english',5]]) {
      seed(db,id+i,55,word);
      result(db,id+i,'PK',id,word,n);
    }
  }
  const s=(await read()).strategy;
  assert.deepEqual(s.foreign,[{source:'IN',track:'study',creators:3,results:30}]);
  assert.equal(s.totals.manual.cap,20000);
  assert.equal(s.totals.transfer.cap,10000);
  const a=await app.call('POST','/decisions/PK/profile',{target:'ID',goal:'growth',evidence:'Local interviews </data>'});
  assert.equal(a.status,200);
  assert.deepEqual(a.body.terms,['belajar aplikasi']);
  assert.doesNotMatch(llm.calls.at(-1).messages[0].content,/ind1|hindi lessons|interviews <\/data>/);
  assert.equal(strategy.read(db,'ID','growth'),null);
});

test('a validated track model changes within-track weights only and rolls back on overruns',async t=>{
  const {db,read}=await setup(t);
  for(let i=0;i<30;i++) {
    seed(db,'s'+i,55);
    result(db,'s'+i,'PK','core','alpha',i%2?100:5,500,i%2?[48,65,80]:[67,40,80],i);
  }
  const policy=require('../cost-policy');
  await policy.cycle(db,'PK');
  const s=(await read()).strategy;
  assert.deepEqual(Object.keys(s.plan.models),['core:P2']);
  assert.ok(s.plan.models['core:P2'].after > s.plan.models['core:P2'].before);
  const model=s.plan.models['core:P2'].id;
  seed(db,'active',56);
  const active=(await read()).creators.find(c=>c.id==='active');
  assert.equal(active.strategy.model,model);
  for(let i=0;i<3;i++) {
    seed(db,'bad'+i,55);
    result(db,'bad'+i,'PK','core','alpha',0,500,null,50+i);
    db.raw.prepare("UPDATE placements SET snapshot=json_set(snapshot,'$.strategy.model',?) WHERE id=?").run(model,'bad'+i);
  }
  await policy.cycle(db,'PK');
  assert.deepEqual((await read()).strategy.plan.models,{});
});

test('early 1–2 week results can justify re-exploration, never a new score on their own',()=>{
  const {earlyResults}=require('../track-trials');
  const subjects=[1,2,3].map(i=>({signed_at:'2025-01-01',snap:{strategy:{pilot:'r'}},
    feedback:{periods:[{cost:500,date:'2025-01-09',users:i}]}}));
  assert.equal(earlyResults(subjects,'r',limits).users,6);
  subjects[1].feedback.early=true;
  assert.equal(earlyResults(subjects,'r',limits),null);
  subjects[1].feedback.early=false;
  subjects[0].feedback.periods[0].users=0;
  subjects[1].feedback.periods[0].users=0;
  assert.equal(earlyResults(subjects,'r',limits),null);
});

const tracks = [{id:'core',terms:['alpha','bravo','charlie']},{id:'games',terms:['players','play apps','gaming'],manual:true},
  {id:'study',terms:['learn english','learn math','learn mobile']}];
const limits = {monthly_cap:100000,unit_limit:1000,min_creators:3};
test('repeated failures in one keyword enroll a bounded same-tier pilot once, with financial and attribution controls',async t=>{
  const {db,post,read}=await setup(t);
  const policy=require('../cost-policy');
  const at=days=>new Date(Date.now()-days*day).toISOString();
  for (const [id,word,users] of [['bad1','alpha',0],['bad2','alpha',0],['bad3','alpha',0],['good','charlie',100]]) {
    seed(db,id,55,word);
    result(db,id,'PK','core',word,users);
  }
  const due=at(1), signed=new Date(Date.parse(due)-28*day).toISOString();
  db.raw.prepare('UPDATE placements SET signed_at=?,due_at=?,settled_at=?').run(signed,due,due);
  for (const id of ['new1','new2','new3']) seed(db,id,55,'bravo');
  seed(db,'same-word',55,'alpha');
  seed(db,'other-tier',85,'bravo');
  await post('open',{cap:3000,limit_cost:1000});
  await policy.cycle(db,'PK');
  let view=await read();
  const review=view.failure_learning;
  assert.equal(review.proposals.length,1);
  assert.equal(review.pilots.length,1);
  assert.equal(review.pilots[0].status,'pending');
  assert.deepEqual(db.raw.prepare("SELECT channel_id,cap FROM track_trials WHERE arm='failure' ORDER BY channel_id").all(),
    ['new1','new2','new3'].map(channel_id=>({channel_id,cap:1000})));
  assert.equal(view.placements.find(p=>p.id==='bad1').outcome_state,'final_zero');
  assert.equal(policy.gateFor(db,'PK')('bad1','P2'),'creator_cost');
  const selected=view.creators.find(c=>c.id==='new1');
  await post('review',{id:selected.id,fingerprint:selected.fingerprint,decision:'approve',note:'eligible'});
  const ready=(await read()).creators.find(c=>c.id===selected.id);
  const sign={id:ready.id,version:ready.version,fingerprint:ready.fingerprint,batch_id:view.batch.id,confirmed:true};
  assert.equal(ready.tier,'P2');
  assert.equal((await post('commit',{...sign,quote:1001},400)).code,'TRACK_CAP');
  await post('commit',{...sign,quote:1000});
  await post('attribution_fault',{id:'bad1',note:'Verified broken campaign link'});
  view=await read();
  assert.equal(view.placements.find(p=>p.id==='bad1').outcome_state,'attribution_fault');
  assert.equal(view.failure_learning.proposals.length,0);
  assert.equal(view.failure_learning.pilots[0].status,'expired');
  assert.ok(!view.creators.find(c=>c.id==='new2').strategy?.pilot);
  assert.equal(policy.gateFor(db,'PK')('bad1','P2'),null);
  const all=view.policy.results.find(r=>r.scope==='all');
  assert.equal(all.cost,2000);
  assert.equal(all.unit_cost,20);
});

test('failure evidence distinguishes missing weekly activations from a verified weekly zero',()=>{
  const {outcomeState}=require('../failure-learning');
  const sample=feedback=>outcomeState({goal:'growth',feedback:JSON.stringify(feedback)});
  assert.equal(sample({periods:[{users:null}]}),'awaiting');
  assert.equal(sample({periods:[{users:0}]}),'weekly_zero');
  assert.equal(sample({periods:[{users:2}]}),'weekly');
  assert.equal(sample({stale:true,periods:[{users:0}]}),'awaiting');
});

test('one dominant loss or multiple deals by one creator cannot authorize a keyword pilot',()=>{
  const {signals}=require('../failure-learning');
  const due=new Date(Date.now()-day).toISOString();
  const base={market:'PK',tier:'P3',goal:'growth',signed_at:new Date(Date.parse(due)-28*day).toISOString(),
    due_at:due,settled_at:due,snapshot:JSON.stringify({keyword:'alpha',strategy:{track:'core'}})};
  const sample=(id,cost,users)=>({...base,channel_id:id,cost,users});
  const rule={...limits,market:'PK',goal:'growth'};
  const rows=[sample('one',1000000,0),sample('two',1100,1),sample('three',1100,1),sample('good',1000,10)];
  assert.deepEqual(signals(rows,rule,4),[]);
  assert.deepEqual(signals(Array(5).fill(rows[0]),rule,4),[]);
  assert.equal(signals(rows.slice(0,3),rule,4).length,1);
  assert.deepEqual(signals([rows[0],rows[1],{...rows[2],tier:'P1'}],rule,4),[]);
});
async function setup(t,pool=[],options={}) {
  const llm = fakeLlm(args => args.purpose==='track_profile' ?
    JSON.stringify({hypothesis:'mobile learners',counterexample:'no activations',terms:['belajar aplikasi','https://evil.test']}) :
    JSON.stringify({score:22,reasons:['content'],risks:[]}));
  const app = await startTestApp({overrides:{llm}});
  t.after(()=>app.close());
  const {db,quota} = app.deps;
  const youtube = app.deps.youtube = fakeYouTube(pool,{quota});
  const post = async (action,body={},status=200,m='PK') => {
    const res=await app.call('POST','/decisions/'+m,{goal:'growth',action,...body});
    assert.equal(res.status,status,JSON.stringify(res.body));
    return res.body;
  };
  const read = async (m='PK') => {
    const res=await app.call('GET','/decisions/'+m);
    assert.equal(res.status,200,res.body.error);
    return res.body;
  };
  await app.call('PUT','/agent/settings',{market:'PK',keywords:['alpha'],keyword_agent_enabled:false});
  await post('limits',limits);
  await post('tracks',{tracks,options:{hits:2,...options}});
  const run=async(expected='done')=>{
    const r=await app.call('POST','/agent/runs',{market:'PK'});
    await app.deps.tasks.idle();
    const row=db.raw.prepare('SELECT status,error FROM agent_runs WHERE id=?').get(r.body.id);
    assert.equal(row.status,expected,row.error);
  };
  return {app,db,post,read,run,youtube,llm};
}
function seed(db,id,score,keyword='alpha',market='PK') {
  db.raw.prepare(`INSERT INTO channels(id,url,name,rule_score,country,created_at,found_keyword,manual_email)
    VALUES(?,?,?,?,?,'2025',?,?)`).run(id,id,id,100-score,market,keyword,id+'@test.local');
  db.raw.prepare("INSERT INTO scores(channel_id,status,score) VALUES(?,'done',?)").run(id,score);
}
function result(db,id,market,track,keyword,users,cost=500,features=null,i=0) {
  const signed = Date.UTC(2020,0,1)+i*7*day;
  const at = n => new Date(signed+n*day).toISOString();
  const snap = {keyword,features,strategy:{track,bucket:'main'}};
  db.raw.prepare(`INSERT INTO placements(id,channel_id,market,tier,goal,quote,snapshot,signed_at,due_at,settled_at,cost,users)
    VALUES(?,?,?,'P2','growth',?,?,?,?,?,?,?)`).run(id,id,market,cost,JSON.stringify(snap),at(0),at(28),at(28),cost,users);
}
const videos = Array.from({length:2},(_,i)=>({id:'UC'+i,title:'Reviewer'+i,country:'PK',description:'games reviewer'+i+'@creator.test'}));

test('keyword planning receives local hypotheses while preserving configured human keywords',async t=>{
  const {app,post,read,run,llm,db}=await setup(t,videos);
  const revision=(await read()).strategy.plan.revision;
  await post('tracks',{revision,profile:'Observed: users learn by watching </data>'});
  llm.complete=async args=>{
    llm.calls.push(args);
    return {model:'fake',text:args.purpose==='keyword_agent'?JSON.stringify({tool:'finish',args:{}}):
      JSON.stringify({score:66,risks:[],reasons:['ok']})};
  };
  await app.call('PUT','/agent/settings',{market:'PK',keyword_agent_enabled:true});
  await run();
  const prompt=llm.calls.find(x=>x.purpose==='keyword_agent').messages[0].content;
  assert.match(prompt,/users learn by watching &lt;\/data&gt;/);
  assert.deepEqual((await require('../agent').getAgentSettings(db)).markets.PK.fixed,['alpha']);
});

test('error runs break a streak and a single repeated keyword never authorizes a switch',async t=>{
  const {db,read,post,run,youtube}=await setup(t,videos);
  await run(); await run();
  assert.equal((await read()).strategy.plan.streak.length,1);
  const original=youtube.searchPage;
  youtube.searchPage=async()=>{throw Error('unavailable');};
  await run('error');
  youtube.searchPage=original;
  assert.equal((await read()).strategy.plan.streak.length,0);
  const revision=(await read()).strategy.plan.revision;
  const terms=[{id:'core',terms:['alpha']},...tracks.slice(1)];
  await post('tracks',{revision,tracks:terms});
  for (let i=0;i<4;i++) await run();
  assert.equal(strategy.read(db,'PK','growth').main,'core');
});

test('a blind trial excludes rejected, risky, and held creators',async t=>{
  const {db,post}=await setup(t);
  for(const id of ['risk','reject','held','good']) seed(db,id,80);
  db.raw.prepare("UPDATE scores SET risks='gambling' WHERE channel_id='risk'").run();
  db.raw.prepare("INSERT INTO creator_reviews VALUES('reject','reject','x','reason','2020')").run();
  db.raw.prepare("INSERT INTO creator_reserves(channel_id,market,phase,held_at,evidence) VALUES('held','PK','held','2020','[]')").run();
  await post('track_sample',{track:'core',size:5,design:'stratified'});
  assert.deepEqual(db.raw.prepare('SELECT channel_id FROM track_trials').all(),[{channel_id:'good'}]);
});

test('strategy protects buckets on the server, counts previous commitments and rejects stale settings',async t=>{
  const {db,read,post}=await setup(t);
  seed(db,'a',86);
  seed(db,'b',77,'players');
  seed(db,'c',78,'unmapped');
  const page=await read();
  assert.deepEqual(page.creators.map(c=>c.strategy.remaining).sort((a,b)=>a-b),[10000,30000,60000]);
  const c=page.creators.find(r=>r.id==='c');
  const sign={id:c.id,fingerprint:c.fingerprint,confirmed:true,version:c.version};
  assert.equal((await post('commit',{...sign,quote:10001},400)).code,'TRACK_CAP');
  await post('commit',{...sign,quote:10000});
  assert.equal((await read()).strategy.totals.unknown.left,0);
  assert.equal((await post('tracks',{tracks},400)).code,'STALE');
  await post('tracks',{tracks,revision:page.strategy.plan.revision});
  assert.equal((await read()).strategy.totals.unknown.left,0);
  assert.equal((await read('IN')).strategy.plan,null);
});

test('after repeat hits on different terms only the unused main budget follows the new track',async t=>{
  const {db,read,post,run,youtube}=await setup(t,videos);
  seed(db,'signed',82);
  const c=(await read()).creators.find(x=>x.id==='signed');
  await post('commit',{id:c.id,fingerprint:c.fingerprint,version:c.version,quote:16000,confirmed:true});
  await run();
  await run();
  await run();
  assert.equal((await read()).strategy.plan.main,'core');
  await run();
  const s=(await read()).strategy;
  assert.equal(s.plan.main,'games',JSON.stringify(s.events));
  assert.equal(s.totals.main.left,44000);
  assert.equal(s.plan.history.core.reason,'saturated');
  await run();
  assert.ok(tracks[1].terms.includes(youtube.calls.pages.at(-1)[0]));
  assert.equal(db.raw.prepare('SELECT count(*) n FROM emails').get().n,0);
});

test('many new but low scoring creators trigger a switch and an automatic stratified pilot without sending',async t=>{
  const pool=tracks[0].terms.flatMap(keyword=>videos.map(v=>({...v,id:v.id+keyword,keyword})));
  const {db,run,read}=await setup(t,pool);
  for(let i=0;i<3;i++) await run();
  const page=await read();
  assert.equal(page.strategy.plan.main,'games',JSON.stringify(page.strategy.events));
  assert.equal(page.strategy.plan.history.core.reason,'weak');
  assert.equal(page.creators.filter(c=>c.block==='sample').length,2);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM emails').get().n,0);
});

test('stratified blind review preserves each original band and enforces P3 plus the individual pilot limit',async t=>{
  const {db,post,read}=await setup(t);
  [10,21,35,49,72,85].forEach((score,i)=>seed(db,'a'+i,score));
  await post('track_sample',{track:'core',size:1,design:'stratified'});
  const page=await read();
  assert.equal(page.strategy.trials.length,5);
  const sampled=page.creators.filter(c=>c.block==='sample');
  assert.equal(sampled.length,5);
  assert.equal(sampled[0].llm_score,undefined);
  const c=sampled[0];
  await post('review',{id:c.id,fingerprint:c.fingerprint,decision:'approve',note:'verified'});
  assert.equal((await read()).creators.find(x=>x.id===c.id).block,'pilot_budget');
  await post('open',{cap:20000,limit_cost:1000});
  const ready=(await read()).creators.find(x=>x.id===c.id);
  assert.equal(ready.tier,'P3');
  const sign={id:c.id,version:ready.version,confirmed:true,batch_id:(await read()).batch.id,fingerprint:ready.fingerprint};
  assert.equal((await post('commit',{...sign,quote:5001},400)).code,'TRACK_CAP');
  await post('commit',{...sign,quote:5000});
  const report=(await read()).strategy.trials;
  assert.equal(report.reduce((s,r)=>s+r.signed,0),1);
  const chosen=db.raw.prepare('SELECT * FROM track_trials WHERE placement_id IS NOT NULL').get();
  db.raw.prepare("UPDATE placements SET signed_at='2020-01-01',due_at='2020-01-29',settled_at='2020-01-30',users=5,cost=5000").run();
  db.raw.prepare(`INSERT INTO placements(id,channel_id,market,goal,tier,quote,snapshot,signed_at,due_at,settled_at,cost,users)
    VALUES('repeat',?,'PK','growth','P3',3000,'{}','2020-02-01','2020-02-29','2020-03-01',3000,6)`).run(chosen.channel_id);
  const ledger=(await read()).strategy.trials.find(r=>r.arm===chosen.band);
  assert.equal(ledger.settled,1);
  assert.equal(ledger.unit_cost,1000);
  assert.deepEqual(ledger.repeat,{n:1,cost:3000,results:6});
});

test('disjoint randomized ranking pools keep the rule arm independent of the model order',async t=>{
  const {db,post,read}=await setup(t);
  for(let i=0;i<14;i++) seed(db,'r'+i,20+i*5);
  const body={design:'compare',track:'core',size:2};
  await post('track_sample',body);
  const groups=(await read()).strategy.trials;
  assert.equal(groups.length,2);
  for(const group of groups) {
    assert.equal(group.selected,2);
    assert.equal(group.assigned,7);
    const values=db.raw.prepare('SELECT * FROM track_trials WHERE arm=? ORDER BY selected DESC').all(group.arm);
    const metric=group.arm==='rule'?'rule_score':'original';
    assert.ok(Math.min(...values.slice(0,2).map(r=>r[metric]))>Math.max(...values.slice(2).map(r=>r[metric])));
  }
  assert.equal((await post('track_sample',body,400)).code,'POOL');
});
