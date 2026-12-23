const { nowIso, newId } = require('./util');

// Insert in the same transaction as the decision. Only fixed summaries go to Lark.
function notify(db, market, level, message, event = newId()) {
  db.raw.prepare(`INSERT INTO policy_notices(id,event,market,level,message,at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(event) DO NOTHING`).run(newId(), event, market, level, message, nowIso());
}

// One reminder per unresolved review. Never copy the channel bio, contact
// details or model output into Lark. Re-scoring may invalidate an approval.
function gamblingReview(db, id) {
  const row = db.raw.prepare(`SELECT c.name,c.description,c.recent_titles,c.country,c.youtube_id,c.fit_flags,
    s.risks,s.reasons,v.at,v.decision FROM channels c JOIN scores s ON s.channel_id=c.id
    LEFT JOIN creator_reviews v ON v.channel_id=c.id WHERE c.id=? AND s.status='done'`).get(id);
  if (!row || row.decision==='reject' || !['PK','IN','BD'].includes(row.country)) return;
  const { gamblingSignal, eligibility } = require('./eligibility');
  if (!gamblingSignal(row)) return;
  if (row.decision && eligibility(db,[id]).get(id)?.decision) return;
  const channel = /^[\w-]{1,64}$/.test(row.youtube_id || '') ? 'https://www.youtube.com/channel/'+row.youtube_id : '';
  const reference = /^[\w-]{1,64}$/.test(id) ? id : '';
  notify(db,row.country,'large','疑似博彩推广，已暂停该博主的新联系与合作。请在「合作决策」按编号复核。 '+reference+' '+channel,
    'gambling:'+row.country+':'+id+':'+(row.at || 'initial'));
}

function configured(config) {
  const c = config.lark;
  return !!(!config.demo && c?.enabled && c.appId && c.appSecret && c.openId);
}

async function deliver(c, row, request) {
  async function post(path, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await request('https://open.larksuite.com/open-apis/' + path, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    const data = res.ok && await res.json();
    if (data?.code !== 0) throw Error('Delivery failed');
    return data;
  }
  const auth = await post('auth/v3/tenant_access_token/internal', { app_id: c.appId, app_secret: c.appSecret });
  if (!auth.tenant_access_token) throw Error('Missing token');
  const label = { small: '小', medium: '中', large: '大', critical: '紧急 · 请介入' }[row.level];
  const text = ['KOL Agent', row.market || '全部市场', label, row.message, row.at].join(' · ');
  await post('im/v1/messages?receive_id_type=open_id', {
    receive_id: c.openId, msg_type: 'text', content: JSON.stringify({ text }), uuid: row.id,
  }, auth.tenant_access_token);
}

// Claim before network I/O. A crashed worker leaves a short lease, not a lost alert.
async function flush({ db, config, larkRequest = fetch }) {
  if (!configured(config)) return;
  for (let i = 0; i < 10 && db.raw.open; i++) {
    const row = db.raw.prepare(`UPDATE policy_notices SET attempts=attempts+1,retry_at=?
      WHERE id=(SELECT id FROM policy_notices WHERE sent_at IS NULL AND attempts<5
        AND (retry_at IS NULL OR retry_at<=?) ORDER BY level='critical' DESC, at LIMIT 1)
      RETURNING *`).get(new Date(Date.now() + 60000).toISOString(), nowIso());
    if (!row) break;
    try {
      await deliver(config.lark, row, larkRequest);
      if (db.raw.open) db.raw.prepare('UPDATE policy_notices SET sent_at=?,error=NULL,retry_at=NULL WHERE id=?').run(nowIso(), row.id);
    } catch {
      if (db.raw.open) db.raw.prepare('UPDATE policy_notices SET retry_at=?,error=? WHERE id=?')
        .run(new Date(Date.now() + 60000 * 2 ** (row.attempts - 1)).toISOString(), 'LARK_DELIVERY_FAILED', row.id);
      break;
    }
  }
}

function start(deps) {
  if (!configured(deps.config)) return () => {};
  const tick = () => flush(deps).catch(() => console.error('Policy notification worker failed'));
  tick();
  const timer = setInterval(tick, 5000);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { notify, gamblingReview, flush, start, configured };
