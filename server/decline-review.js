const { parseJson, nowIso, fail } = require('./util');
const { notify } = require('./policy-notices');

const labels = { price:'报价不合适', timing:'档期不合适', fit:'产品不匹配', uninterested:'无合作意向', optout:'要求停止联系', unknown:'原因待确认' };
const optout = /unsubscribe|do(?:n['’]t| not) (?:email|contact|message) me|stop (?:emailing|contacting|messaging) me|remove me from|退订|不要再联系|请勿联系/i;
const known = reason => Object.hasOwn(labels,reason);

function collect(db) {
  const rows = db.raw.prepare(`SELECT e.id,e.id email_id,NULL reply_id,e.reply_at,e.reply_text,e.reply_analysis,c.country FROM emails e
    JOIN channels c ON c.id=e.channel_id LEFT JOIN decline_reviews d ON d.id=e.id
    WHERE d.id IS NULL AND e.reply_at IS NOT NULL AND e.reply_text IS NOT NULL
    UNION ALL SELECT 'reply-'||r.id,e.id,r.id,r.received_at,r.body,r.analysis,c.country FROM replies r
    JOIN emails e ON e.id=r.email_id JOIN channels c ON c.id=e.channel_id
    LEFT JOIN decline_reviews d ON d.id='reply-'||r.id
    WHERE d.id IS NULL AND r.direction='inbound' AND julianday(r.received_at)>julianday(e.reply_at)`).all();
  const example = db.raw.prepare(`SELECT id,decision,rationale FROM decline_reviews
    WHERE market=? AND reason=? AND source='human' AND reusable=1 AND julianday(reviewed_at)<=julianday(?)
    ORDER BY reviewed_at DESC,rowid DESC LIMIT 1`);
  const insert = db.raw.prepare(`INSERT OR IGNORE INTO decline_reviews
    (id,email_id,reply_id,market,reason,decision,source,learned_from,learned_note,received_at) VALUES(?,?,?,?,?,?,?,?,?,?)`);
  for (const row of rows) {
    const analysis = parseJson(row.reply_analysis, {});
    const stop = optout.test(row.reply_text) || analysis?.decline_reason==='optout';
    if (!stop && analysis?.intent!=='decline') continue;
    const reason = stop ? 'optout' : known(analysis.decline_reason) ? analysis.decline_reason : 'unknown';
    const market = row.country || 'unknown';
    const precedent = !stop && reason!=='unknown' && example.get(market,reason,row.reply_at);
    insert.run(row.id,row.email_id,row.reply_id,market,reason,stop?'hold':precedent?.decision || 'pending',
      precedent?'learned':'initial',precedent?.id || null,precedent?.rationale || null,row.reply_at);
  }
}

function review(db, id, input) {
  const row=db.raw.prepare('SELECT * FROM decline_reviews WHERE id=?').get(id);
  if (!row) throw fail('NOT_FOUND','Decline not found',404);
  if ((input.previous ?? null)!==row.reviewed_at) throw fail('STALE','Reload the review',409);
  const {reason,decision}=input;
  const note=typeof input.note==='string' ? input.note.trim() : '';
  if (!known(reason) || !['hold','reopen','misclassified'].includes(decision) || !note || note.length>500)
    throw fail('REVIEW','Choose a reason and decision and record a rationale');
  if ((row.reason==='optout' || reason==='optout') && (decision!=='hold' || reason!=='optout'))
    throw fail('OPTOUT','Explicit stop-contact request');
  const reusable=input.reusable===true && !['unknown','optout'].includes(reason) && decision!=='misclassified';
  const corrected = decision==='misclassified' ? input.corrected_intent : null;
  if (decision==='misclassified' && !['willing','question','auto_reply','other'].includes(corrected))
    throw fail('INTENT','Choose the corrected reply intent');
  db.raw.prepare(`UPDATE decline_reviews SET reason=?,decision=?,source='human',reviewed_at=?,rationale=?,
    reusable=?,corrected_intent=?,learned_from=NULL,learned_note=NULL WHERE id=?`).run(reason,decision,nowIso(),note,Number(reusable),corrected,id);
}

function list(db) {
  return db.raw.prepare(`SELECT d.*,c.name,COALESCE(r.body,e.reply_text) reply_text,
    CASE WHEN r.id IS NULL THEN e.reply_analysis ELSE r.analysis END reply_analysis FROM decline_reviews d
    JOIN emails e ON e.id=d.email_id JOIN channels c ON c.id=e.channel_id LEFT JOIN replies r ON r.id=d.reply_id ORDER BY d.received_at DESC`).all()
    .map(({reply_analysis,...row})=>({...row,summary:parseJson(reply_analysis)?.summary_zh || ''}));
}

function daily(db, now=new Date()) {
  const local=new Date(now.getTime()+8*3600000);
  const day=local.toISOString().slice(0,10);
  return db.raw.transaction(()=>{
    collect(db);
    if (local.getUTCHours()<9 || db.raw.prepare('SELECT 1 FROM policy_notices WHERE event=?').get('declines:'+day)) return;
    const cutoff=day+'T00:00:00+08:00';
    const rows=db.raw.prepare(`SELECT reason,decision,COUNT(*) n FROM decline_reviews WHERE digest_day IS NULL
      AND julianday(received_at)<julianday(?) GROUP BY reason,decision`).all(cutoff);
    if (!rows.length) return;
    const totals=new Map();
    for (const r of rows) {
      const label = r.decision==='misclassified' ? '人工纠正误判' : labels[r.reason];
      totals.set(label,(totals.get(label) || 0)+r.n);
    }
    const n=rows.reduce((sum,r)=>sum+r.n,0);
    const reopened=rows.reduce((sum,r)=>sum+(r.decision==='reopen'?r.n:0),0);
    notify(db,null,'small',day+' 拒绝复盘，新增归集 '+n+' 封。'+
      [...totals].map(([reason,count])=>reason+' '+count).join('，')+'。可重启 '+reopened+'，详见外联页。','declines:'+day);
    db.raw.prepare('UPDATE decline_reviews SET digest_day=? WHERE digest_day IS NULL AND julianday(received_at)<julianday(?)').run(day,cutoff);
  })();
}

function start({db}) {
  const tick=()=>{try { daily(db); } catch (e) { console.error('Decline review failed',e.message); }};
  tick();
  const timer=setInterval(tick,60000);
  timer.unref();
  return ()=>clearInterval(timer);
}
module.exports={collect,review,list,daily,start,known};
