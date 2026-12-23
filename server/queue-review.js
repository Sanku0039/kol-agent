const { candidatesByIds } = require('./channels');
const { channelRecord } = require('./youtube-discovery');
const { nowIso, fail, parseJson } = require('./util');
const { notify } = require('./policy-notices');

// Recovery uses the same evidence and scoring paths as a normal discovery
// run. A provider failure postpones the next attempt to limit retry costs.
async function refreshQueue(deps, emails, now = new Date()) {
  const { db, youtube, llm } = deps;
  const retry = parseJson(db.raw.prepare("SELECT value FROM settings WHERE key='queue_review_retry'").get()?.value);
  if (retry && Date.parse(retry)>now.getTime()) throw fail('QUEUE_REVIEW_WAIT','Queue review is waiting to retry');
  try {
    if (!youtube.isConfigured() || !llm.isConfigured()) throw fail('QUEUE_REVIEW_CONFIG','Configure evidence and scoring providers');
    for (let offset=0; offset<emails.length; offset+=25) {
      const batch = emails.slice(offset,offset+25);
      const rows = await candidatesByIds(db,batch.map(email=>email.channel_id));
      if (rows.some(row=>!row.youtube_id)) throw fail('QUEUE_REVIEW_ID','A queued channel has no YouTube ID');
      const items = await youtube.channels(rows.map(row=>row.youtube_id),['snippet','statistics']);
      const byId = new Map(items.map(item=>[item.id,item]));
      for (const row of rows) {
        const item=byId.get(row.youtube_id);
        if (!item) throw fail('QUEUE_REVIEW_EVIDENCE','A queued channel could not be refreshed');
        const latest=channelRecord(item,{markets:['PK','IN','BD']});
        if (latest.country && latest.country!==row.country) {
          await db.exec(`UPDATE emails SET status='draft',scheduled_at=NULL,sender_key=NULL,error='market_changed'
            WHERE channel_id=? AND status='scheduled'`,[row.id]);
        }
        await db.exec(`UPDATE channels SET name=?,description=?,country=COALESCE(?,country),subscribers=?,
          avg_views=?,video_count=?,rule_score=?,fit_reasons=?,fit_flags=?,updated_at=? WHERE id=?`,
        [latest.name,latest.description,latest.country,latest.subscribers,latest.avg_views,latest.video_count,
          latest.rule_score,JSON.stringify(latest.fit_reasons),JSON.stringify(latest.fit_flags),nowIso(),row.id]);
      }
      const fresh = await candidatesByIds(db,rows.map(row=>row.id));
      const {evidence}=await deps.enrich(fresh);
      if (fresh.some(row=>!evidence[row.id] || evidence[row.id].failed))
        throw fail('QUEUE_REVIEW_EVIDENCE','Recent videos are unavailable');
      const result=await deps.reviewChannels(fresh,{evidence});
      if (result.reviewed!==fresh.length || result.unavailable) throw fail('QUEUE_REVIEW_SCORE','Scoring did not finish');
    }
    for (const market of new Set(emails.map(email=>email.country))) await require('./cost-policy').cycle(db,market);
    db.raw.prepare("DELETE FROM settings WHERE key='queue_review_retry'").run();
  } catch (error) {
    db.raw.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('queue_review_retry',?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(JSON.stringify(new Date(now.getTime()+15*60000).toISOString()),nowIso());
    notify(db,null,'critical','积压邮件重新评分未完成，已暂停本轮发送。请检查数据源、配额和模型余额。',
      'queue-review:'+now.toISOString().slice(0,10));
    throw error;
  }
}
module.exports={refreshQueue};
