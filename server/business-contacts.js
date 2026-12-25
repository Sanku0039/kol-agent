const {parseJson,nowIso,fail,EMAIL_SHAPE}=require('./util');
const {isGenericEmail,isTypoEmail}=require('./contact-extract');
const normalize=value=>String(value || '').trim().toLowerCase();

function addresses(row) {
  const contacts=parseJson(row.contacts,{});
  const all=[row.manual_email,...(contacts.emails || []).map(item=>item.value)];
  return [...new Set(all.map(normalize).filter(email=>EMAIL_SHAPE.test(email) &&
    (email===normalize(row.manual_email) || (!isGenericEmail(email) && !isTypoEmail(email)))))];
}

function groups(db) {
  const rows=db.raw.prepare(`SELECT c.id,c.name,c.manual_email,x.data contacts,e.id email_id,e.to_email,e.status,e.error,
    e.reply_at FROM channels c LEFT JOIN channel_contacts x ON x.channel_id=c.id
    LEFT JOIN emails e ON e.channel_id=c.id`).all();
  const confirmed=new Set(db.raw.prepare('SELECT email,channel_id FROM contact_representations').all()
    .map(row=>row.email+'|'+row.channel_id));
  const grouped=new Map();
  for (const row of rows) {
    for (const email of new Set([...addresses(row),normalize(row.to_email)].filter(Boolean))) {
      if (!grouped.has(email)) grouped.set(email,{email,channels:[],replied:false});
      const group=grouped.get(email);
      group.replied ||= normalize(row.to_email)===email && !!row.reply_at;
      group.channels.push({id:row.id,name:row.name,confirmed:confirmed.has(email+'|'+row.id)});
    }
  }
  return [...grouped.values()].filter(group=>group.channels.length>1);
}

function confirm(db,input) {
  const email=normalize(input.email);
  const group=groups(db).find(row=>row.email===email);
  const ids=input.channel_ids;
  const note=typeof input.note==='string'?input.note.trim():'';
  if (!group?.replied || !Array.isArray(ids) || new Set(ids).size!==ids.length ||
      !note || note.length>500 || ids.some(id=>!group.channels.some(channel=>channel.id===id)))
    throw fail('REPRESENTATION','Confirm the represented channels after receiving a reply and record the evidence');
  const save=db.raw.prepare(`INSERT INTO contact_representations VALUES(?,?,?,?)
    ON CONFLICT(email,channel_id) DO UPDATE SET note=excluded.note,confirmed_at=excluded.confirmed_at`);
  db.raw.prepare('DELETE FROM contact_representations WHERE email=?').run(email);
  for (const id of ids) save.run(email,id,note,nowIso());
  require('./contact-preferences').sync(db);
}

function needsConfirmation(db,channelId) {
  return groups(db).some(group=>group.channels.some(channel=>channel.id===channelId && !channel.confirmed));
}

function availableBackups(db,row) {
  return addresses(row).filter(email=>email!==normalize(row.to_email) &&
    !db.raw.prepare(`SELECT 1 FROM emails WHERE id<>? AND lower(trim(to_email))=?
      AND (sent_at IS NOT NULL OR status IN ('scheduled','sending','sent','replied','needs_check'))`).get(row.id,email) &&
    !db.raw.prepare('SELECT 1 FROM outreach_delivery_history WHERE lower(trim(to_email))=?').get(email));
}

function backups(db) {
  return db.raw.prepare(`SELECT e.id,e.channel_id,c.name,e.to_email,c.manual_email,x.data contacts FROM emails e
    JOIN channels c ON c.id=e.channel_id LEFT JOIN channel_contacts x ON x.channel_id=c.id
    WHERE e.status='failed' AND e.error LIKE 'Bounced:%' AND e.reply_at IS NULL`).all()
    .map(row=>({...row,alternatives:availableBackups(db,row)}))
    .filter(row=>row.alternatives.length).map(({contacts,manual_email,...row})=>row);
}

// Only a received delivery-failure report qualifies. Network errors and
// uncertain SMTP outcomes cannot authorize another address.
function backup(db,channelId) {
  return db.raw.transaction(()=>{
    const row=db.raw.prepare(`SELECT e.*,c.manual_email,x.data contacts FROM emails e JOIN channels c ON c.id=e.channel_id
      LEFT JOIN channel_contacts x ON x.channel_id=c.id WHERE c.id=?`).get(channelId);
    if (!row || row.status!=='failed' || !row.error?.startsWith('Bounced:') || row.reply_at ||
        !db.raw.prepare("SELECT 1 FROM replies WHERE email_id=? AND direction='bounce'").get(row.id))
      throw fail('BOUNCE_REQUIRED','Confirm a delivery failure before selecting a backup');
    const preferences=require('./contact-preferences').sync(db);
    const next=availableBackups(db,row).find(address=>!preferences.blocked(channelId,address));
    if (!next) throw fail('NO_BACKUP','No unused business backup address');
    db.raw.prepare(`INSERT INTO outreach_delivery_history(email_id,channel_id,to_email,sender_key,sent_at,last_attempt_at,
      status,subject,body,smtp_message_id,archived_at) VALUES(?,?,?,?,?,?,'bounced',?,?,?,?)`)
      .run(row.id,channelId,normalize(row.to_email),row.sender_key,row.sent_at,row.last_attempt_at,row.subject,row.body,row.smtp_message_id,nowIso());
    db.raw.prepare(`UPDATE emails SET to_email=?,status='draft',sender_key=NULL,scheduled_at=NULL,sent_at=NULL,
      last_attempt_at=NULL,attempts=0,error=NULL,smtp_message_id=NULL,updated_at=? WHERE id=?`).run(next,nowIso(),row.id);
    db.raw.prepare('UPDATE channels SET manual_email=?,updated_at=? WHERE id=?').run(next,nowIso(),channelId);
    return {id:row.id,email:next};
  })();
}

function duplicate(db,email) {
  const current=db.raw.prepare('SELECT youtube_id FROM channels WHERE id=?').get(email.channel_id);
  const match=db.raw.prepare(`SELECT e.id FROM emails e JOIN channels c ON c.id=e.channel_id WHERE e.id<>?
    AND (e.status IN ('sent','replied','sending','needs_check') OR e.sent_at IS NOT NULL)
    AND (lower(trim(e.to_email))=? OR c.id=? OR (? IS NOT NULL AND c.youtube_id=?)) LIMIT 1`)
    .get(email.id,normalize(email.to_email),email.channel_id,current?.youtube_id || null,current?.youtube_id || null);
  return !!match || !!db.raw.prepare('SELECT 1 FROM outreach_delivery_history WHERE lower(trim(to_email))=?')
    .get(normalize(email.to_email));
}
module.exports={addresses,groups,confirm,needsConfirmation,backups,backup,duplicate};
