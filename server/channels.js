/**
 * Reading and writing channels. Rows come out of the `candidates` view with
 * JSON columns parsed, in the shape the scoring and outreach modules expect.
 */
const { newId, nowIso, parseJson } = require('./util');
const { inList } = require('./db');

const JSON_LIST = ['fit_reasons', 'fit_flags', 'recent_titles', 'llm_reasons', 'llm_risks', 'draft_issues'];

function hydrate(row) {
  if (!row) return row;
  const out = { ...row };
  for (const k of JSON_LIST) out[k] = parseJson(row[k], []);
  out.contacts = parseJson(row.contacts, null);
  out.evidence_zh = parseJson(row.evidence_zh, null);
  return out;
}

async function listCandidates(db, where = '1=1', params = []) {
  return (await db.query(`SELECT * FROM candidates WHERE ${where}`, params)).rows.map(hydrate);
}

async function candidatesByIds(db, ids) {
  if (!ids.length) return [];
  return listCandidates(db, `id IN (${inList(ids)})`, ids);
}

async function searchCandidates(db, searchId) {
  return listCandidates(db, 'id IN (SELECT channel_id FROM search_hits WHERE search_id = ?)', [searchId]);
}

/**
 * Store what a search found. Channels already known are refreshed (numbers
 * and rule score) but count as seen; new ones are inserted up to `maxNew`,
 * the rest are left for a later search to pick up.
 *
 * Every keyword that returned a channel is one search_hits row; on a new
 * channel only the first (the keyword that found it) has was_new = 1. A new
 * channel also records that first discovery: keyword, run, time and arm.
 *
 * With `queue` (agent runs), every new channel is inserted and waits in the
 * queue (queued_at set) until the run picks what it works on (pickForRun):
 * nothing found is thrown away, its quota is spent already.
 *
 * @param p.runId   the agent run behind the search, if any
 * @param p.armOf   keyword → 'fixed' | 'agent' | 'manual' (default 'manual')
 * @param p.queue   insert every new channel as queued (maxNew is ignored)
 * @returns {{ inserted: string[], seen: string[], over_limit: number }}
 */
async function upsertChannels(db, { searchId, channels, maxNew = Infinity, runId = null, armOf = () => 'manual', queue = false }) {
  const out = { inserted: [], seen: [], over_limit: 0 };
  const now = nowIso();
  const hitsOf = (ch) => (ch.hits && ch.hits.length ? ch.hits : [{ keyword: '', market: '' }]);
  const addHits = async (tx, channelId, ch, isNew) => {
    for (const [i, h] of hitsOf(ch).entries()) {
      await tx.exec(
        'INSERT OR IGNORE INTO search_hits (search_id, channel_id, keyword, market, was_new) VALUES (?, ?, ?, ?, ?)',
        [searchId, channelId, h.keyword || '', h.market || '', isNew && i === 0 ? 1 : 0]
      );
    }
  };
  await db.transaction(async (tx) => {
    for (const ch of channels) {
      const existing = await tx.queryOne('SELECT id FROM channels WHERE youtube_id = ? OR url = ?', [ch.youtube_id, ch.url]);
      if (existing) {
        await tx.exec(
          `UPDATE channels SET name = ?, country = COALESCE(?, country), subscribers = ?, avg_views = ?, video_count = ?,
             description = ?, rule_score = ?, fit_reasons = ?, fit_flags = ?, updated_at = ? WHERE id = ?`,
          [ch.name, ch.country, ch.subscribers, ch.avg_views, ch.video_count, ch.description, ch.rule_score,
            JSON.stringify(ch.fit_reasons || []), JSON.stringify(ch.fit_flags || []), now, existing.id]
        );
        await addHits(tx, existing.id, ch, false);
        require('./policy-notices').gamblingReview(tx, existing.id);
        out.seen.push(existing.id);
        continue;
      }
      if (!queue && out.inserted.length >= maxNew) { out.over_limit++; continue; }
      const id = newId();
      const first = ch.hits?.[0]?.keyword || null;
      await tx.exec(
        `INSERT INTO channels (id, youtube_id, url, name, country, subscribers, avg_views, video_count, description,
           rule_score, fit_reasons, fit_flags, found_by, search_id, source, found_keyword, found_run_id, found_at, arm, created_at,
           queued_at, processed_run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'youtube', ?, ?, ?, ?, ?, ?, ?)`,
        [id, ch.youtube_id, ch.url, ch.name, ch.country, ch.subscribers, ch.avg_views, ch.video_count, ch.description,
          ch.rule_score, JSON.stringify(ch.fit_reasons || []), JSON.stringify(ch.fit_flags || []), ch.found_by || null, searchId,
          first, runId, now, armOf(first) || 'manual', now, queue ? now : null, queue ? null : runId]
      );
      await addHits(tx, id, ch, true);
      out.inserted.push(id);
    }
  });
  return out;
}

/**
 * Queued channels of a market's agent runs (found by a run of that market),
 * oldest first, then best rule score.
 * @param p.exceptRun  leave out this run's own channels
 */
async function queuedChannels(db, { market, exceptRun = null, limit = 1000000 }) {
  return (await db.query(
    `SELECT id, arm, found_keyword, found_run_id, queued_at FROM channels
     WHERE queued_at IS NOT NULL AND found_run_id IN (SELECT id FROM agent_runs WHERE market = ?) AND found_run_id IS NOT ?
     ORDER BY queued_at, rule_score DESC LIMIT ?`,
    [market, exceptRun, limit]
  )).rows;
}

/** A run takes these channels off the queue: its later steps work on them. */
async function takeChannels(db, ids, runId) {
  if (!ids.length) return;
  await db.exec(`UPDATE channels SET queued_at = NULL, processed_run_id = ? WHERE id IN (${inList(ids)})`, [runId, ...ids]);
}

/**
 * A run that could not score (the model unavailable) puts its channels back
 * on the queue, in their old place (the time they were found), for the next
 * run. Channels that already have an email are left alone.
 * @returns how many went back
 */
async function requeueChannels(db, ids) {
  if (!ids?.length) return 0;
  const r = await db.exec(
    `UPDATE channels SET queued_at = COALESCE(found_at, created_at, ?), processed_run_id = NULL
     WHERE id IN (${inList(ids)}) AND id NOT IN (SELECT channel_id FROM emails WHERE channel_id IS NOT NULL)`,
    [nowIso(), ...ids]
  );
  return r?.changes ?? r?.rowCount ?? ids.length;
}

async function createSearch(db, { source = 'manual', runId = null, markets = [], keywords = [] }) {
  const id = newId();
  await db.exec(
    'INSERT INTO searches (id, source, run_id, markets, keywords, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, source, runId, JSON.stringify(markets), JSON.stringify(keywords), 'running', nowIso()]
  );
  return id;
}

async function finishSearch(db, id, { status = 'complete', found = 0, newChannels = 0, dropped = 0, quotaUsed = 0, error = null }) {
  await db.exec(
    `UPDATE searches SET status = ?, found = ?, new_channels = ?, dropped_outside_market = ?, quota_used = ?, error = ?, finished_at = ?
     WHERE id = ?`,
    [status, found, newChannels, dropped, quotaUsed, error, nowIso(), id]
  );
}

const searchRow = (r) => (r ? { ...r, markets: parseJson(r.markets, []), keywords: parseJson(r.keywords, []) } : null);

module.exports = { hydrate, listCandidates, candidatesByIds, searchCandidates, upsertChannels, queuedChannels, takeChannels, requeueChannels, createSearch, finishSearch, searchRow };
