const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs');
const os=require('os');
const path=require('path');
const {openDb}=require('../db');
const {readShowcase,render,publicUrl}=require('../../scripts/export-showcase');

test('showcase exports real evidence and excludes payment amounts, negotiations, estimates and generated batches',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kol-showcase-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'example.db');
  const db=openDb(file);
  db.raw.prepare("INSERT INTO channels(id,url,name,country,manual_email,created_at) VALUES('c','https://www.youtube.com/@example?private=secret','Example','PK','secret@example.test','2025')").run();
  db.raw.prepare("INSERT INTO import_batches(id,kind,options,created_at) VALUES('fake','deals',?, '2025')").run(JSON.stringify({generated:true}));
  const put=db.raw.prepare(`INSERT INTO deals(id,import_id,name,market,channel_id,estimated,excluded,excluded_reason,
    users,tier_at_signing,prepay_pkr,paid_pkr,deal_date,created_at) VALUES(?,?,'Example','PK','c',?,?,?,?, 'P2',987654321,123456789,'2025-01-01','2025')`);
  put.run('real','manual',0,0,null,65);
  put.run('costly','manual',0,1,'over_cost_per_user:10',5);
  put.run('estimated','manual',1,0,null,999);
  put.run('generated','fake',0,0,null,888);
  put.run('excluded','manual',0,1,'invalid record',777);
  db.raw.prepare("INSERT INTO deal_weeks(id,deal_id,seq,pay_date,amount_pkr,users_cumulative) VALUES('w','real',1,'2025-01-08',123456789,65)").run();
  const version=db.raw.pragma('user_version',{simple:true});
  db.close();
  const data=readShowcase(file,new Date('2025-03-01'));
  assert.equal(data.creators.length,2);
  assert.deepEqual(data.creators.map(r=>r.users).sort(),[65,null].sort());
  assert.equal(data.creators[0].url,'https://www.youtube.com/@example');
  assert.deepEqual(Object.keys(data.creators[0]).sort(),['number','market','name','date','tier','users','url','status'].sort());
  const html=render(data);
  for(const secret of ['987654321','123456789','secret@example.test','private=secret','prepay_pkr','paid_pkr']) assert.ok(!html.includes(secret),secret);
  const check=new (require('better-sqlite3'))(file,{readonly:true});
  assert.equal(check.pragma('user_version',{simple:true}),version);
  check.close();
});

test('exported names cannot escape the JSON script and channel links use public YouTube destinations',()=>{
  const data={creators:[{name:'</script><script>alert(1)</script>'}]};
  const html=render(data);
  assert.ok(!html.includes('</script><script>alert'));
  const json=html.match(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.deepEqual(JSON.parse(json),data);
  assert.equal(publicUrl('javascript:alert(1)'),null);
  assert.equal(publicUrl('https://www.youtube.com.evil.test/@x'),null);
  assert.equal(publicUrl('https://www.youtube.com/@creator?token=private'),'https://www.youtube.com/@creator');
});

test('the standalone page renders real rows, filters evidence and keeps channel names as text',()=>{
  const {JSDOM}=require('../../client/node_modules/jsdom');
  const data={at:'2026-12-01T00:00:00Z',limit:20,creators:[
    {name:'<img src=x onerror=alert(1)>',market:'PK',tier:'P1',date:'2026-10-23',users:40,url:null,status:'已回传'},
    {name:'Second',market:'PK',tier:'P2',date:'2026-10-24',users:25,url:'https://www.youtube.com/@example',status:'已回传'}
  ]};
  const dom=new JSDOM(render(data),{runScripts:'dangerously'});
  try {
    const d=dom.window.document;
    assert.equal(d.getElementById('users').textContent,'65');
    assert.equal(d.querySelectorAll('#rows tr').length,2);
    assert.equal(d.querySelectorAll('#rows img').length,0);
    const input=d.getElementById('search');
    input.value='second';
    input.dispatchEvent(new dom.window.Event('input'));
    assert.equal(d.querySelectorAll('#rows tr').length,1);
    assert.equal(d.querySelector('#rows a').href,'https://www.youtube.com/@example');
    d.getElementById('tier').value='P1';
    d.getElementById('tier').dispatchEvent(new dom.window.Event('input'));
    assert.equal(d.querySelector('#rows').textContent,'暂无匹配记录');
  } finally {dom.window.close();}
});
