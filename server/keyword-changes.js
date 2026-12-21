/**
 * Every change to a market's keyword lists, by a person or by the keyword
 * agent, is one row in keyword_changes: what was added or retired, from
 * which list (arm), by whom, why, and in which run. A change can be undone:
 * the undo is a new row pointing at the one it reverts.
 */
const { nowIso } = require('./util');

const ARMS = ['fixed', 'agent'];
const ACTIONS = ['add', 'retire'];
const ACTORS = ['human', 'agent'];

/** Added / retired keywords between two settings objects (cleanAgentSettings shape). */
function diffKeywords(before, after) {
  const out = [];
  for (const market of Object.keys(after.markets || {})) {
    for (const arm of ARMS) {
      const was = before.markets?.[market]?.[arm] || [];
      const now = after.markets[market][arm] || [];
      const wasSet = new Set(was.map(k => k.toLowerCase()));
      const nowSet = new Set(now.map(k => k.toLowerCase()));
      for (const k of now) if (!wasSet.has(k.toLowerCase())) out.push({ market, arm, keyword: k, action: 'add' });
      for (const k of was) if (!nowSet.has(k.toLowerCase())) out.push({ market, arm, keyword: k, action: 'retire' });
    }
  }
  return out;
}

async function recordChanges(db, changes, { actor = 'human', reason = null, runId = null, revertsId = null } = {}) {
  if (!ACTORS.includes(actor)) throw new Error(`Unknown actor: ${actor}`);
  const at = nowIso();
  const ids = [];
  for (const c of changes) {
    if (!ARMS.includes(c.arm) || !ACTIONS.includes(c.action)) throw new Error(`Bad keyword change: ${c.arm} ${c.action}`);
    await db.exec(
      `INSERT INTO keyword_changes (market, arm, keyword, action, reason, actor, run_id, reverts_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [c.market, c.arm, c.keyword, c.action, c.reason ?? reason, actor, runId, revertsId, at]
    );
    ids.push((await db.queryOne('SELECT last_insert_rowid() AS id')).id);
  }
  for (const market of new Set(changes.map(c => c.market))) {
    const count = changes.filter(c => c.market === market).length;
    require('./policy-notices').notify(db, market, revertsId || count > 3 ? 'medium' : 'small',
      (revertsId ? '搜索词已回滚' : '搜索词已更新') + ' · ' + count + ' 项');
  }
  return ids;
}

async function listChanges(db, { market = null, limit = 100 } = {}) {
  const rows = (await db.query(
    `SELECT k.*, EXISTS (SELECT 1 FROM keyword_changes r WHERE r.reverts_id = k.id) AS reverted
     FROM keyword_changes k ${market ? 'WHERE k.market = ?' : ''} ORDER BY k.id DESC LIMIT ?`,
    market ? [market, limit] : [limit]
  )).rows;
  return rows.map(r => ({ ...r, reverted: !!r.reverted }));
}

/** The change that undoes `c`: an add becomes a retire and back. */
const inverseOf = (c) => ({ market: c.market, arm: c.arm, keyword: c.keyword, action: c.action === 'add' ? 'retire' : 'add' });

module.exports = { ARMS, ACTIONS, ACTORS, diffKeywords, recordChanges, listChanges, inverseOf };
