/**
 * Where the next agent search of a keyword continues: one row per (market,
 * keyword) in search_cursors with the page it fetches and YouTube's token
 * for it. No row = the first page.
 *
 * A search reads the cursor (cursorOf); the cursor moves only when that
 * page's hits are stored (advance, inside the transaction that writes them):
 * a run that fails between the two fetches the same page again instead of
 * skipping it. The last page (no next token) wraps back to the first.
 * A token YouTube no longer takes, or a keyword back from saturation, starts
 * from the first page again (reset).
 */
const { nowIso } = require('./util');

const keyOf = (keyword) => String(keyword ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/** @returns {{ page, token }} the page the next search of `keyword` fetches */
function cursorOf(db, market, keyword) {
  const r = db.raw.prepare('SELECT page, page_token FROM search_cursors WHERE market = ? AND keyword = ?').get(market, keyOf(keyword));
  return r && r.page_token ? { page: r.page, token: r.page_token } : { page: 1, token: null };
}

/**
 * After a page's hits are stored: the next search fetches the next page, or
 * the first after the last one. Call inside the transaction storing the hits.
 * @param moves [{ market, keyword, page, next_token }]
 */
async function advance(tx, moves, runId = null) {
  for (const m of moves || []) {
    const next = m.next_token ? { page: m.page + 1, token: m.next_token } : { page: 1, token: null };
    await tx.exec(
      `INSERT INTO search_cursors (market, keyword, page, page_token, run_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (market, keyword) DO UPDATE SET page = excluded.page, page_token = excluded.page_token,
         run_id = excluded.run_id, updated_at = excluded.updated_at`,
      [m.market, keyOf(m.keyword), next.page, next.token, runId, nowIso()]
    );
  }
}

/** Back to the first page. */
async function reset(db, market, keyword) {
  await db.exec('DELETE FROM search_cursors WHERE market = ? AND keyword = ?', [market, keyOf(keyword)]);
}

/** searchChannels' `cursors` option for one market's agent searches. */
const forSearch = (db) => ({
  get: (q, region) => cursorOf(db, region, q),
  reset: (q, region) => reset(db, region, q),
});

module.exports = { keyOf, cursorOf, advance, reset, forSearch };
