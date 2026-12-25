const test=require('node:test');
const assert=require('node:assert/strict');
const {startTestApp}=require('./helpers');
const preferences=require('../contact-preferences');
const {eligibility,blocked}=require('../eligibility');
const {collect}=require('../decline-review');

async function setup(t) {
  const app=await startTestApp();
  t.after(()=>app.close());
  const {db}=app.deps;
  function channel(id,address=id+'@example.test',name=id) {
    db.raw.prepare("INSERT INTO channels(id,url,name,country,manual_email,created_at) VALUES(?,?,?,'PK',?,'2025')").run(id,'https://www.youtube.com/@'+id,name,address);
    db.raw.prepare("INSERT INTO scores(channel_id,status,score) VALUES(?,'done',90)").run(id);
  }
  function email(id,body='Do not contact me again',date='2025-01-01') {
    db.raw.prepare(`INSERT INTO emails(id,channel_id,to_email,status,reply_at,reply_text,created_at)
      VALUES(?,?,?,'replied',?,?,'2024')`).run(id,id,id+'@example.test',date,body);
  }
  function reply(id,body,date='2025-02-01',sender='one@example.test',target='one') {
    db.raw.prepare("INSERT INTO replies(id,email_id,direction,from_email,body,received_at) VALUES(?,?,'inbound',?,?,?)").run(id,target,sender,body,date);
    collect(db);
  }
  return {app,db,channel,email,reply};
}

test('optout persists across rescoring and address changes, confirmed identities inherit it, same names do not',async t=>{
  const {app,db,channel,email}=await setup(t);
  channel('one');email('one');
  channel('two','two@example.test','one');
  channel('third');
  collect(db);
  assert.equal(blocked(db,'one'),'reply_decline');
  assert.equal(blocked(db,'two'),null);
  db.raw.prepare("UPDATE emails SET to_email='changed@example.test' WHERE id='one'").run();
  assert.equal(blocked(db,'one'),'reply_decline');
  const link=await app.call('POST','/outreach/contact-identities',{a:'one',b:'two',kind:'public_link',
    evidence:'https://www.youtube.com/@one/about links @two',confirmed:true});
  assert.equal(link.status,200);
  assert.equal(blocked(db,'two'),'reply_decline');
  db.raw.prepare("INSERT INTO emails(id,channel_id,to_email,status,scheduled_at,created_at) VALUES('third','third','new@example.test','scheduled','2025','2025')").run();
  preferences.link(db,{a:'two',b:'third',kind:'confirmed_owner',evidence:'Inbound ownership confirmation',confirmed:true});
  assert.equal(db.raw.prepare("SELECT status FROM emails WHERE id='third'").get().status,'draft');
  assert.equal(blocked(db,'third'),'reply_decline');
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM contact_stops').get().n,1);
});

test('explicit later consent restores only its channel and address, while refusals and other safety holds remain',async t=>{
  const {db,channel,email,reply}=await setup(t);
  channel('one');email('one');
  channel('two');
  preferences.link(db,{a:'one',b:'two',kind:'confirmed_owner',evidence:'Owner reply',confirmed:true});
  reply('question','What is your budget?');
  assert.equal(blocked(db,'one'),'reply_decline');
  reply('wrong','You may contact me again','2025-02-02','stranger@example.test');
  assert.equal(blocked(db,'one'),'reply_decline');
  reply('negative','I do not agree. You may contact me again','2025-02-03');
  assert.equal(blocked(db,'one'),'reply_decline');
  reply('yes','You may contact me again about this collaboration.\nOn Mon, 1 Jan 2025 wrote:\n> Do not contact me again','2025-02-04');
  assert.equal(blocked(db,'one'),null);
  assert.equal(blocked(db,'two'),'reply_decline');
  assert.equal(blocked(db,'one','other@example.test'),'reply_decline');
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM contact_consents').get().n,1);
  db.raw.prepare("UPDATE scores SET risks='[\"scam\"]' WHERE channel_id='one'").run();
  assert.ok(eligibility(db,['one']).get('one').block);
  reply('stop-again','Stop contacting me','2025-02-05');
  assert.equal(blocked(db,'one'),'reply_decline');
});

test('mailbox-only refusal applies to that mailbox, and confirmed agency channels inherit a broad refusal',async t=>{
  const {db,channel,email}=await setup(t);
  channel('one');email('one','Stop emailing me at this address');
  collect(db);
  assert.equal(blocked(db,'one'),'reply_decline');
  db.raw.prepare("UPDATE emails SET to_email='other@example.test' WHERE id='one'").run();
  assert.equal(blocked(db,'one'),null);
  channel('agent');email('agent');
  channel('represented');
  const save=db.raw.prepare("INSERT INTO contact_representations VALUES('agency@example.test',?,'Confirmed representation','2025')");
  save.run('agent');save.run('represented');
  collect(db);
  assert.equal(blocked(db,'represented'),'reply_decline');
});
