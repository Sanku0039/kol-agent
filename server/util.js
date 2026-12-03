const crypto = require('crypto');

const newId = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();

/** JSON.parse that returns `fallback` for null, '' or bad JSON. */
function parseJson(v, fallback = null) {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v !== 'string') return v;
  try {
    const out = JSON.parse(v);
    return out ?? fallback;
  } catch {
    return fallback;
  }
}

/** An error the routes turn into a 4xx with a machine-readable code. */
function fail(code, message, status = 400) {
  const e = new Error(message);
  e.code = code;
  e.status = status;
  return e;
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

module.exports = { newId, nowIso, parseJson, fail, EMAIL_SHAPE };
