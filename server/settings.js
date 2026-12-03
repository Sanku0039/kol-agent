/**
 * Settings live in one key → JSON table. Each area (agent, outreach, roi)
 * owns one key and cleans its own value on the way in and out, so a bad or
 * missing value always reads back as the defaults.
 */
const { nowIso, parseJson } = require('./util');

async function getSetting(db, key, fallback = {}) {
  const row = await db.queryOne('SELECT value FROM settings WHERE key = ?', [key]);
  return parseJson(row?.value, fallback);
}

async function setSetting(db, key, value) {
  const json = JSON.stringify(value);
  const at = nowIso();
  await db.exec(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, json, at]
  );
  return value;
}

/** Merge a patch into a stored object. */
async function patchSetting(db, key, patch) {
  const cur = await getSetting(db, key, {});
  return setSetting(db, key, { ...(cur && typeof cur === 'object' ? cur : {}), ...patch });
}

module.exports = { getSetting, setSetting, patchSetting };
