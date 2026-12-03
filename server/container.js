/**
 * Builds everything the server needs from a config. index.js (the real
 * server), demo.js and the route tests all go through here; tests swap in
 * fakes by passing them in `overrides`.
 */
const { openDb } = require('./db');
const { createAuth } = require('./auth');
const { createSecrets } = require('./secrets');
const { createLlm } = require('./llm');
const { createQuota } = require('./youtube-quota');
const { createYouTube } = require('./youtube');
const { createTasks } = require('./tasks');
const work = require('./channel-work');

function buildDeps(config, overrides = {}) {
  const db = overrides.db || openDb(config.dbPath);
  const quota = overrides.quota || createQuota({ db, dailyLimit: config.youtube.dailyQuota });
  const deps = {
    config,
    db,
    auth: overrides.auth || createAuth({ email: config.admin.email, password: config.admin.password, secret: config.sessionSecret }),
    secrets: overrides.secrets || createSecrets(config.mailboxKey),
    llm: overrides.llm || createLlm({ config, db }),
    quota,
    youtube: overrides.youtube || createYouTube({ apiKey: config.youtube.apiKey, quota }),
    tasks: overrides.tasks || createTasks(),
    ...overrides,
  };
  // Shared channel work: the Discovery routes and the Agent call the same.
  deps.enrich = (rows) => work.enrichChannels(deps, rows);
  deps.reviewChannels = (rows, opts) => work.reviewChannels(deps, rows, opts);
  deps.routes = buildRoutes(deps);
  return deps;
}

function buildRoutes(deps) {
  const mounts = [];
  const add = (path, file) => mounts.push({ path, router: require(file)(deps) });
  add('/settings', './routes/settings');
  add('/discovery', './routes/discovery');
  return mounts;
}

module.exports = { buildDeps };
