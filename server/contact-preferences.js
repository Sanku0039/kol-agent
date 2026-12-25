const {nowIso,fail}=require('./util');
const normalize=value=>String(value || '').trim().toLowerCase();
const stopText=/unsubscribe|do(?:n['’]t| not) (?:ever )?(?:email|contact|message) (?:me|us|this channel)|never (?:email|contact|message) (?:me|us)|stop (?:emailing|contacting|messaging) (?:me|us)|no further (?:emails|messages)|remove me from|退订|不要再联系|以后.{0,5}(?:别|不要)联系|请勿联系|停止联系/i;
const consentText=/(?:you (?:can|may)|please|i (?:agree|consent) to) (?:resume contact|contact me again|email me again)|我(?:同意|允许)(?:你们)?(?:恢复|重新)联系|(?:可以|请)(?:再|重新)联系我/i;
const negative=/do(?:n['’]t| not)|not (?:agree|consent)|never|不要|不同意|不允许|别再/i;
const fresh=at=>Number.isFinite(Date.parse(at)) && Date.parse(at)<=Date.now();
function clean(body) {return require('./reply-sync').stripQuoted(body);}
function scopeOf(body) {
  if (/this (?:email|address)|这个邮箱|此邮箱/i.test(body)) return 'email';
  if (/this channel|这个频道|此频道/i.test(body)) return 'channel';
  return 'creator';
}
function canonical(value) {
  try {
    const u=new URL(value);
    if (!['youtube.com','www.youtube.com','m.youtube.com'].includes(u.hostname)) return null;
    const pathname=u.pathname.replace(/\/$/,'');
    return pathname.startsWith('/channel/') ? pathname : pathname.toLowerCase();
  } catch {return null;}
}

function reader(db) {
  const stops=db.raw.prepare('SELECT * FROM contact_stops').all();
  const consents=db.raw.prepare('SELECT * FROM contact_consents').all();
  const channels=db.raw.prepare('SELECT id,youtube_id,url,manual_email FROM channels').all();
  const graph=new Map(channels.map(c=>[c.id,new Set([c.id])]));
  const join=(a,b)=>{graph.get(a)?.add(b);graph.get(b)?.add(a);};
  const aliases=new Map();
  for (const c of channels) {
    for (const key of [c.youtube_id && 'id:'+c.youtube_id,canonical(c.url) && 'url:'+canonical(c.url)].filter(Boolean)) {
      if (aliases.has(key)) join(c.id,aliases.get(key));
      else aliases.set(key,c.id);
    }
  }
  for (const r of db.raw.prepare('SELECT a,b FROM contact_identity_links').all()) join(r.a,r.b);
  const representations=db.raw.prepare('SELECT email,channel_id FROM contact_representations').all();
  const agencies=new Map();
  for (const r of representations) {
    const email=normalize(r.email);
    if (agencies.has(email)) join(agencies.get(email),r.channel_id);
    else agencies.set(email,r.channel_id);
  }
  function related(stop,id) {
    if (stop.channel_id===id) return true;
    if (stop.scope!=='creator') return false;
    const roots=[stop.channel_id,...channels.filter(c=>
      (stop.youtube_id && c.youtube_id===stop.youtube_id) || (canonical(stop.url) && canonical(stop.url)===canonical(c.url))).map(c=>c.id)];
    const seen=new Set(roots), queue=[...roots];
    for (let i=0;i<queue.length;i++) for (const next of graph.get(queue[i]) || []) {
      if (!seen.has(next)) {seen.add(next);queue.push(next);}
    }
    return seen.has(id);
  }
  function affected(stop,id,email) {
    return (email && normalize(stop.email)===normalize(email)) || (stop.scope!=='email' && related(stop,id));
  }
  function blocked(id,email) {
    return stops.some(s=>affected(s,id,email) && !consents.some(c=>c.stop_id===s.id && c.channel_id===id &&
      c.email===normalize(email) && Date.parse(c.at)>Date.parse(s.at)));
  }
  return {stops,consents,affected,blocked};
}

function sync(db) {
  const insert=db.raw.prepare('INSERT OR IGNORE INTO contact_stops VALUES(?,?,?,?,?,?,?,?)');
  const declines=db.raw.prepare(`SELECT d.id,d.received_at,c.id channel_id,c.youtube_id,c.url,e.to_email,
    COALESCE(r.from_email,e.to_email) sender,COALESCE(r.body,e.reply_text) body
    FROM decline_reviews d JOIN emails e ON e.id=d.email_id JOIN channels c ON c.id=e.channel_id
    LEFT JOIN replies r ON r.id=d.reply_id WHERE d.reason='optout'`).all();
  for (const r of declines) {
    const body=clean(r.body);
    insert.run(r.id,r.channel_id,normalize(r.sender || r.to_email),r.youtube_id,r.url,scopeOf(body),body,r.received_at);
  }
  const view=reader(db);
  const incoming=db.raw.prepare(`SELECT r.id,r.body,r.received_at,r.from_email,e.to_email,e.channel_id
    FROM replies r JOIN emails e ON e.id=r.email_id WHERE r.direction='inbound' AND r.from_email IS NOT NULL
    ORDER BY r.received_at`).all();
  const lift=db.raw.prepare('INSERT OR IGNORE INTO contact_consents VALUES(?,?,?,?,?,?)');
  for (const r of incoming) {
    const body=clean(r.body), email=normalize(r.from_email);
    if (!fresh(r.received_at) || email!==normalize(r.to_email) || stopText.test(body) ||
        negative.test(body) || !consentText.test(body)) continue;
    for (const stop of view.stops) {
      if (Date.parse(r.received_at)>Date.parse(stop.at) && view.affected(stop,r.channel_id,email))
        lift.run(stop.id,r.channel_id,email,r.id,body,r.received_at);
    }
  }
  const current=reader(db);
  const pending=db.raw.prepare("SELECT id,channel_id,to_email FROM emails WHERE status='scheduled'").all();
  const cancel=db.raw.prepare("UPDATE emails SET status='draft',scheduled_at=NULL,sender_key=NULL,error='stop_contact' WHERE id=? AND status='scheduled'");
  for (const e of pending) if (current.blocked(e.channel_id,e.to_email)) cancel.run(e.id);
  return current;
}

function link(db,input) {
  const ids=[input.a,input.b].sort();
  const evidence=typeof input.evidence==='string'?input.evidence.trim():'';
  if (input.confirmed!==true || ids.some(id=>typeof id!=='string') || ids[0]===ids[1] || !evidence || evidence.length>1000 ||
      !['public_link','confirmed_owner','confirmed_agency'].includes(input.kind) ||
      ids.some(id=>!db.raw.prepare('SELECT 1 FROM channels WHERE id=?').get(id)))
    throw fail('IDENTITY','Choose two channels and record verified ownership or agency evidence');
  db.raw.prepare('INSERT INTO contact_identity_links VALUES(?,?,?,?,?) ON CONFLICT(a,b) DO UPDATE SET kind=excluded.kind,evidence=excluded.evidence,at=excluded.at')
    .run(...ids,input.kind,evidence,nowIso());
  sync(db);
}

function list(db) {
  const view=reader(db);
  return {stops:view.stops,consents:view.consents,links:db.raw.prepare('SELECT * FROM contact_identity_links ORDER BY at DESC').all()};
}
module.exports={sync,reader,link,list,stopText};
