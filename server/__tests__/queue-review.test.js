const test=require('node:test');
const assert=require('node:assert/strict');
const {startTestApp,fakeYouTube,fakeLlm}=require('./helpers');
const {processDue}=require('../send-queue');
const {saveOutreachSettings}=require('../outreach');

async function setup(t,unavailable=false) {
  const now=new Date();
  const channels=['old','backlog','new'].map(id=>({id,title:id,country:'PK',description:'Mobile app creator',
    uploads:[{title:'Latest mobile tutorial'}]}));
  const youtube=fakeYouTube(channels);
  const llm=fakeLlm(args=>{
    if (unavailable) throw Object.assign(Error('Balance exhausted'),{status:402});
    const name=/channel_name: (.+)|name: (.+)/.exec(args.messages[0].content);
    const id=name[1] || name[2];
    return JSON.stringify({score:{old:60,backlog:85,new:95}[id],risks:[],reasons:['fit']});
  });
  const sent=[];
  const app=await startTestApp({overrides:{youtube,llm,mailer:{send:async msg=>{sent.push(msg);return {messageId:'mock'};}}}});
  t.after(()=>app.close());
  const {db}=app.deps;
  await saveOutreachSettings(db,{send_markets:['PK'],sender_by_market:{PK:'env'},daily_cap:15});
  for (const [index,id] of ['old','backlog','new'].entries()) {
    db.raw.prepare(`INSERT INTO channels(id,youtube_id,url,name,country,description,created_at)
      VALUES(?,?,?,?,'PK','old description',?)`).run(id,id,id,id,now.toISOString());
    db.raw.prepare("INSERT INTO scores(channel_id,status,score) VALUES(?,'done',?)").run(id,[95,60,50][index]);
    db.raw.prepare(`INSERT INTO emails(id,channel_id,to_email,subject,body,status,sender_key,scheduled_at,created_at)
      VALUES(?,?,?,'Hello','An invitation','scheduled','env',?,?)`)
      .run(id,id,id+'@example.test',new Date(now.getTime()+(id==='new'?3600000:-86400000)).toISOString(),now.toISOString());
  }
  return {app,db,now,sent,llm,youtube};
}

test('recovery refreshes all unsent scheduled creators and prioritizes their newest scores across backlog and new mail',async t=>{
  const {app,db,now,sent,llm}=await setup(t);
  const result=await processDue(app.deps,{now});
  assert.equal(result.replanned,3);
  assert.equal(llm.calls.length,3);
  assert.deepEqual(sent.map(msg=>msg.to),['new@example.test']);
  const remaining=db.raw.prepare("SELECT id,scheduled_at FROM emails WHERE status='scheduled' ORDER BY scheduled_at").all();
  assert.deepEqual(remaining.map(row=>row.id),['backlog','old']);
  assert.ok(Date.parse(remaining[0].scheduled_at)-now.getTime()>=3*60000);
  assert.equal(db.raw.prepare("SELECT description FROM channels WHERE id='old'").get().description,'Mobile app creator');
});

test('incomplete recovery scoring sends nothing, queues a notice and backs off provider retries',async t=>{
  const {app,db,now,sent,llm,youtube}=await setup(t,true);
  await processDue(app.deps,{now});
  const calls=[llm.calls.length,youtube.calls.channels];
  await processDue(app.deps,{now:new Date(now.getTime()+60000)});
  assert.equal(sent.length,0);
  assert.deepEqual([llm.calls.length,youtube.calls.channels],calls);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM emails WHERE status='scheduled'").get().n,3);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM policy_notices WHERE event LIKE 'queue-review:%'").get().n,1);
});

test('new risk evidence removes a high-scoring creator from recovered sending',async t=>{
  const {app,db,now,sent}=await setup(t);
  app.deps.llm.complete=async()=>({text:JSON.stringify({score:100,risks:['诈骗'],reasons:['risk']})});
  await processDue(app.deps,{now});
  assert.equal(sent.length,0);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM emails WHERE status='draft' AND error='brand_safety'").get().n,3);
});
