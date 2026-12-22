/**
 * Settings that come from the environment. Read once at start-up; tests and
 * the demo build their own config with loadConfig(overrides).
 */
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_LLM_MONTHLY_CAP_USD = 20;

function loadConfig(overrides = {}, env = process.env) {
  const str = (k, d = '') => (env[k] !== undefined && env[k] !== '' ? String(env[k]) : d);
  const int = (k, d) => {
    const n = parseInt(env[k], 10);
    return Number.isFinite(n) ? n : d;
  };
  const cfg = {
    port: int('PORT', 8080),
    dbPath: path.resolve(ROOT, str('KOL_DB_PATH', './data/kol-agent.db')),
    demo: str('KOL_DEMO') === 'true',
    admin: { email: str('ADMIN_EMAIL').toLowerCase(), password: str('ADMIN_PASSWORD') },
    negotiator: { email: str('NEGOTIATOR_EMAIL').trim().toLowerCase(), password: str('NEGOTIATOR_PASSWORD') },
    sessionSecret: str('SESSION_SECRET'),
    mailboxKey: str('MAILBOX_ENCRYPTION_KEY'),
    // keyLabel: what quota_ledger.key_id records (default: a short hash of the key)
    youtube: { growthQuota: Math.max(0, int('YOUTUBE_GROWTH_DAILY', 1000)), apiKey: str('YOUTUBE_API_KEY'), dailyQuota: int('YOUTUBE_QUOTA_DAILY', 10000), keyLabel: str('YOUTUBE_KEY_LABEL') },
    llm: {
      apiKey: str('OPENAI_API_KEY'),
      baseUrl: str('OPENAI_BASE_URL', 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
      model: str('OPENAI_MODEL', 'deepseek-chat'),
      // Hard monthly cap in USD (llm.js); always on, 20 when unset or invalid.
      monthlyCapUsd: (() => {
        const n = parseFloat(env.LLM_MONTHLY_CAP_USD);
        return Number.isFinite(n) && n > 0 ? n : DEFAULT_LLM_MONTHLY_CAP_USD;
      })(),
    },
    lark: {
      enabled: str('LARK_ENABLED') === 'true',
      appId: str('LARK_APP_ID'), appSecret: str('LARK_APP_SECRET'), openId: str('LARK_OPEN_ID'),
    },
    smtp: {
      host: str('SMTP_HOST', 'smtp.gmail.com'),
      port: int('SMTP_PORT', 465),
      user: str('SMTP_USER'),
      pass: str('SMTP_PASS').replace(/\s+/g, ''),
    },
    // Reading replies over IMAP: off unless REPLY_SYNC_ENABLED=true.
    replySync: { enabled: str('REPLY_SYNC_ENABLED') === 'true' },
    // One Gmail that reads replies for every market (REPLY_GMAIL_USER / _PASS);
    // sending is unchanged.
    replyInbox: (() => {
      const c = { user: str('REPLY_GMAIL_USER'), pass: str('REPLY_GMAIL_PASS').replace(/\s+/g, '') };
      return c.user && c.pass ? c : null;
    })(),
    // Optional: a country's own Gmail, for reading replies only.
    replyInboxes: Object.fromEntries(['PK', 'IN', 'BD']
      .map(m => [m, { user: str(`REPLY_GMAIL_${m}_USER`), pass: str(`REPLY_GMAIL_${m}_PASS`).replace(/\s+/g, '') }])
      .filter(([, c]) => c.user && c.pass)),
    emailDryRun: str('EMAIL_DRY_RUN') === 'true',
    // Background jobs (send queue, reply sync, daily schedule). Off in tests.
    background: str('NODE_ENV') !== 'test' && str('KOL_BACKGROUND', 'true') !== 'false',
    clientDist: path.join(ROOT, 'client', 'dist'),
  };
  return deepMerge(cfg, overrides);
}

function deepMerge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object'
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}

module.exports = { loadConfig, ROOT };
