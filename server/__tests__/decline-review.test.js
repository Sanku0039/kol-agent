const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const { collect, daily, review, list } = require('../decline-review');
const { blocked } = require('../eligibility');

test('Outreach shows the corrected intent while retaining the model assessment',async t=>{
  const app=await require('./helpers').startTestApp();
  t.after(()=>app.close());
  const {db}=app.deps;
  db.raw.exec(`INSERT INTO channels(id,name,url,country,created_at) VALUES('c','Creator','u','PK','2025');
    INSERT INTO emails(id,channel_id,to_email,status,reply_at,reply_text,reply_analysis,created_at)
    VALUES('e','c','c@example.test','replied','2026-01-01','What is the budget?','{"intent":"decline"}','2025')`);
  const load=async()=>(await app.call('GET','/outreach/overview')).body;
  assert.equal((await load()).decline_reviews[0].reason,'unknown');
  const result=await app.call('POST','/outreach/replies/e/review',{reason:'unknown',decision:'misclassified',
    corrected_intent:'willing',note:'Asking for our budget',reusable:true});
  assert.equal(result.status,200);
  const data=await load();
  assert.equal(data.items[0].contact.reply_analysis.intent,'willing');
  assert.equal(data.decline_reviews[0].reusable,0);
  assert.equal(JSON.parse(db.raw.prepare('SELECT reply_analysis FROM emails').get().reply_analysis).intent,'decline');
});

test('daily declines are bundled once and reviewed decisions apply to comparable future replies', t=>{
  const db=openDb(':memory:');
  t.after(()=>db.close());
  const at='2026-01-01T15:30:00Z';
  function seed(id,market='PK',reason='timing') {
    db.raw.prepare('INSERT INTO channels(id,name,url,country,created_at) VALUES(?,?,?,?,?)').run(id,id,id,market,at);
    db.raw.prepare('INSERT INTO emails(id,channel_id,to_email,reply_at,reply_text,reply_analysis,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(id,id,id+'@private.example.test',at,'Booked this month',JSON.stringify({intent:'decline',decline_reason:reason}),at);
  }
  seed('first');
  collect(db);
  assert.equal(blocked(db,'first'),'reply_decline');
  review(db,'first',{decision:'reopen',reason:'timing',note:'Invite to a later campaign',reusable:true});
  db.raw.prepare("UPDATE decline_reviews SET reviewed_at='2026-01-01T15:20:00Z' WHERE id='first'").run();
  seed('similar');
  seed('elsewhere','IN');
  seed('optout','PK','optout');
  seed('unclear','PK','unknown');
  collect(db);
  const similar=list(db).find(r=>r.id==='similar');
  assert.equal(similar.source,'learned');
  assert.equal(similar.learned_from,'first');
  assert.equal(blocked(db,'similar'),null);
  assert.equal(blocked(db,'elsewhere'),'reply_decline');
  assert.equal(blocked(db,'unclear'),'reply_decline');
  review(db,'unclear',{reason:'unknown',decision:'misclassified',corrected_intent:'question',note:'Asked about budget'});
  assert.equal(list(db).find(r=>r.id==='unclear').corrected_intent,'question');
  assert.equal(blocked(db,'unclear'),null);
  assert.throws(()=>review(db,'optout',{reason:'timing',decision:'reopen',note:'try again'}),/stop-contact/);
  db.raw.prepare(`INSERT INTO replies(id,email_id,direction,body,received_at) VALUES('second','similar','inbound','please stop emailing me','2026-01-01T15:59:00Z')`).run();
  daily(db,new Date('2026-01-02T00:59:00Z'));
  assert.equal(blocked(db,'similar'),'reply_decline');
  const messages=()=>db.raw.prepare('SELECT message FROM policy_notices').all();
  assert.equal(messages().length,0);
  daily(db,new Date('2026-01-02T01:00:00Z'));
  daily(db,new Date('2026-01-02T01:01:00Z'));
  assert.equal(messages().length,1);
  assert.match(messages()[0].message,/归集 6 封/);
  assert.match(messages()[0].message,/要求停止联系 2/);
  assert.match(messages()[0].message,/人工纠正误判 1/);
  assert.doesNotMatch(messages()[0].message,/private|Booked|similar/);
});
