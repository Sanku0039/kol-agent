const test=require('node:test');
const assert=require('node:assert/strict');
const {startTestApp,testConfig}=require('./helpers');
const contacts=require('../business-contacts');
const outreach=require('../outreach');
const {processDue}=require('../send-queue');

async function setup(t) {
  const app=await startTestApp({config:testConfig({smtp:{host:'smtp.invalid',user:'sender@example.test',pass:'test',port:465}})});
  t.after(()=>app.close());
  const {db}=app.deps;
  function seed(id,email,alternatives=[],youtubeId=id) {
    db.raw.prepare(`INSERT INTO channels(id,youtube_id,url,name,country,manual_email,created_at)
      VALUES(?,?,?,?,'PK',?,'2026-01-01')`).run(id,youtubeId,id,id,email);
    db.raw.prepare("INSERT INTO scores(channel_id,status,score) VALUES(?,'done',80)").run(id);
    db.raw.prepare("INSERT INTO channel_contacts(channel_id,data,checked_at) VALUES(?,?,'2026-01-01')")
      .run(id,JSON.stringify({emails:[email,...alternatives].map(value=>({value,where:'about'}))}));
    db.raw.prepare(`INSERT INTO emails(id,channel_id,to_email,subject,body,status,created_at)
      VALUES(?,?,?,'Invitation','A collaboration invitation','draft','2026-01-01')`).run(id,id,email);
  }
  return {app,db,seed};
}

test('backup requires a confirmed bounce, preserves delivery history and accounts for the original send',async t=>{
  const {app,db,seed}=await setup(t);
  seed('a','first@example.test',['backup@example.test']);
  const select=()=>app.call('POST','/outreach/channels/a/backup',{});
  assert.equal((await select()).status,400);
  const now=new Date().toISOString();
  db.raw.prepare(`UPDATE emails SET status='needs_check',last_attempt_at=?,sender_key='env' WHERE id='a'`).run(now);
  assert.equal((await select()).status,400);
  db.raw.prepare("UPDATE emails SET status='failed',error='Bounced: first@example.test does not accept mail',sent_at=?").run(now);
  assert.equal((await select()).status,400,'a failed status alone is insufficient');
  db.raw.prepare(`INSERT INTO replies(id,email_id,direction,body,received_at)
    VALUES('bounce','a','bounce','Delivery failed',?)`).run(now);
  assert.equal((await select()).status,200);
  assert.equal(db.raw.prepare('SELECT to_email FROM emails').get().to_email,'backup@example.test');
  assert.equal(db.raw.prepare('SELECT to_email FROM outreach_delivery_history').get().to_email,'first@example.test');
  assert.ok((await outreach.sentAddresses(db)).has('first@example.test'));
  assert.equal((await outreach.senderState(db,'env',new Date())).sentToday,1);
  assert.equal(db.raw.prepare('SELECT status FROM emails').get().status,'draft');
  assert.equal((await select()).status,400);
});

test('shared email retains separate channels and requires an actual reply before representation is confirmed',async t=>{
  const {app,db,seed}=await setup(t);
  seed('one','agency@example.test');
  seed('two','AGENCY@example.test');
  assert.equal(contacts.groups(db).length,1);
  assert.equal(contacts.needsConfirmation(db,'two'),true);
  const payload={email:'agency@example.test',channel_ids:['one','two'],note:'Agent confirmed both channels'};
  assert.equal((await app.call('POST','/outreach/contacts/confirm',payload)).status,400);
  db.raw.prepare("UPDATE emails SET status='replied',reply_at='2026-01-02' WHERE id='one'").run();
  assert.equal((await app.call('POST','/outreach/contacts/confirm',{...payload,channel_ids:['unknown']})).status,400);
  assert.equal((await app.call('POST','/outreach/contacts/confirm',payload)).status,200);
  assert.equal(contacts.needsConfirmation(db,'two'),false);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM channels').get().n,2);
  const view=await app.call('GET','/outreach/overview');
  assert.equal(view.body.business_contacts[0].channels.every(row=>row.confirmed),true);
});

test('normal inbox synchronization automatically selects a known backup after a confirmed delivery failure',async t=>{
  const {app,db,seed}=await setup(t);
  seed('bounced','original@example.test',['alternate@example.test']);
  const now=new Date();
  const sentAt=new Date(now.getTime()-3600000).toISOString();
  db.raw.prepare("UPDATE emails SET status='sent',sent_at=?,last_attempt_at=?,sender_key='env'").run(sentAt,sentAt);
  const bounce={messageId:'delivery-failure',from:'mailer-daemon@googlemail.com',
    subject:'Delivery Status Notification (Failure)',date:now.toISOString(),
    text:'Address not found. Your message was not delivered to original@example.test.'};
  const result=await require('../reply-sync').syncReplies({...app.deps,now,
    config:{...app.deps.config,smtp:{host:'smtp.gmail.com',user:'sender@example.test',pass:'mock'}},
    openInbox:async()=>({fetchSince:async()=>[bounce],close:async()=>{}})});
  assert.equal(result.bounces,1);
  const row=db.raw.prepare('SELECT to_email,status FROM emails').get();
  assert.deepEqual(row,{to_email:'alternate@example.test',status:'draft'});
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM outreach_delivery_history').get().n,1);
});

test('last-mile duplicate check stops the same mailbox or channel even with another sender or address',async t=>{
  const {app,db,seed}=await setup(t);
  seed('sent','shared@example.test',[],'youtube-one');
  seed('agency','SHARED@example.test',[],'youtube-two');
  assert.throws(()=>seed('alias','alternate@example.test',[],'youtube-one'),/UNIQUE/);
  seed('independent','different@example.test',[],'youtube-three');
  const now=new Date();
  db.raw.prepare("UPDATE emails SET status='sent',sent_at=? WHERE id='sent'").run(now.toISOString());
  for (const id of ['agency']) db.raw.prepare("UPDATE emails SET status='scheduled',scheduled_at=?,sender_key='another' WHERE id=?")
    .run(now.toISOString(),id);
  let sends=0;
  const result=await processDue({...app.deps,mailer:{send:async()=>{sends++;}},log:{info(){},warn(){}}},{now});
  assert.equal(sends,0);
  assert.equal(result.held,1);
  assert.equal(contacts.duplicate(db,db.raw.prepare("SELECT * FROM emails WHERE id='independent'").get()),false);
});
