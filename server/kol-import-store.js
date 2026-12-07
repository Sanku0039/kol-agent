/**
 * Writes paste-import records (see kol-import.js) into the channel list.
 *
 * One import = one transaction + one `import_batches` row (kind 'paste'), so
 * a bad paste can be traced by batch id.
 *
 * Per record (YouTube rows only; the agent works on YouTube):
 *   channels — matched by channel URL / id, else by @handle in the URL.
 *              Existing values are only overwritten by non-empty pasted
 *              values, so re-pasting a thinner sheet never erases data.
 *              An email in the sheet becomes the channel's outreach address.
 *   Nothing pasted is dropped: unmapped columns and the deal columns of a
 *   row (status, price, …) are merged into extra_fields.
 *
 * Imported channels are never emailed by the agent on their own: they have
 * no draft until someone asks for one on the Outreach page.
 */
const { newId, nowIso, parseJson } = require('./util');

const handleOf = (url) => (/youtube\.com\/@([^/?#]+)/i.exec(url || '') || [])[1]?.toLowerCase() || null;
const channelIdOf = (url) => (/youtube\.com\/channel\/(UC[\w-]+)/.exec(url || '') || [])[1] || null;

function mergeExtra(existingJson, incoming) {
  return JSON.stringify({ ...(parseJson(existingJson, {}) || {}), ...incoming });
}

async function findChannel(tx, k) {
  const url = k.profile_url || '';
  const ytId = channelIdOf(url);
  if (ytId) {
    const hit = await tx.queryOne('SELECT id, extra_fields FROM channels WHERE youtube_id = ?', [ytId]);
    if (hit) return hit;
  }
  if (url) {
    const hit = await tx.queryOne('SELECT id, extra_fields FROM channels WHERE LOWER(url) = LOWER(?)', [url]);
    if (hit) return hit;
  }
  const handle = handleOf(url) || (k.username ? String(k.username).toLowerCase() : null);
  if (handle) {
    const rows = (await tx.query("SELECT id, url, extra_fields FROM channels WHERE LOWER(url) LIKE '%/@' || ?", [handle])).rows;
    if (rows.length === 1) return rows[0];
  }
  return null;
}

async function upsertChannel(tx, batchId, rec) {
  const k = rec.kol;
  const extra = { ...(rec.extra || {}), ...(rec.deal ? { deal: rec.deal } : {}) };
  const existing = await findChannel(tx, k);
  if (existing) {
    await tx.exec(
      `UPDATE channels SET
         name         = COALESCE(?, name),
         subscribers  = COALESCE(?, subscribers),
         avg_views    = COALESCE(?, avg_views),
         country      = COALESCE(?, country),
         manual_email = COALESCE(?, manual_email),
         whatsapp     = COALESCE(?, whatsapp),
         extra_fields = ?,
         import_batch_id = ?,
         updated_at   = ?
       WHERE id = ?`,
      [k.display_name || null, k.followers ?? null, k.avg_views ?? null, k.country || null, k.email || null, k.whatsapp || null,
        mergeExtra(existing.extra_fields, extra), batchId, nowIso(), existing.id]
    );
    return { id: existing.id, created: false };
  }
  const id = newId();
  const url = k.profile_url || `https://www.youtube.com/@${k.username}`;
  await tx.exec(
    `INSERT INTO channels (id, youtube_id, url, name, country, subscribers, avg_views, manual_email, whatsapp,
       extra_fields, import_batch_id, source, arm, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paste', 'import', ?)`,
    [id, channelIdOf(url), url, k.display_name || k.username, k.country || null, k.followers ?? null, k.avg_views ?? null,
      k.email || null, k.whatsapp || null, JSON.stringify(extra), batchId, nowIso()]
  );
  return { id, created: true };
}

/**
 * @param db  { transaction }
 * @param {object} p
 * @param {Array} p.records  output of kol-import.buildRecords
 * @param {object} p.mapping colIndex → field key (stored for audit)
 */
async function commitImport(db, { records, mapping }) {
  const batchId = newId();
  const stats = { batch_id: batchId, rows: records.length, created: 0, updated: 0, skipped: 0, skipped_rows: [] };

  await db.transaction(async (tx) => {
    for (const rec of records) {
      const errors = [...(rec.errors || [])];
      if (!errors.length && rec.kol?.platform && rec.kol.platform !== 'youtube') errors.push('not_youtube');
      if (errors.length) {
        stats.skipped++;
        stats.skipped_rows.push({ row: rec.rowIndex + 2, errors }); // +2: header + 1-based
        continue;
      }
      const r = await upsertChannel(tx, batchId, rec);
      if (r.created) stats.created++; else stats.updated++;
    }
    await tx.exec(
      `INSERT INTO import_batches (id, kind, rows, options, created_at) VALUES (?, 'paste', ?, ?, ?)`,
      [batchId, records.length, JSON.stringify({ mapping: mapping || {}, created: stats.created, updated: stats.updated, skipped: stats.skipped }), nowIso()]
    );
  });
  return stats;
}

module.exports = { commitImport };
