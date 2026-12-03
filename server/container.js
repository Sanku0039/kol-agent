/**
 * Builds everything the server needs from a config. index.js (the real
 * server), demo.js and the route tests all go through here; tests swap in
 * fakes by passing them in `overrides`.
 */
const { openDb } = require('./db');
const { createAuth } = require('./auth');
const { createSecrets } = require('./secrets');

function buildDeps(config, overrides = {}) {
  const db = overrides.db || openDb(config.dbPath);
  const deps = {
    config,
    db,
    auth: overrides.auth || createAuth({ email: config.admin.email, password: config.admin.password, secret: config.sessionSecret }),
    secrets: overrides.secrets || createSecrets(config.mailboxKey),
    ...overrides,
  };
  deps.routes = buildRoutes(deps);
  return deps;
}

function buildRoutes(deps) {
  const mounts = [];
  const add = (path, file) => mounts.push({ path, router: require(file)(deps) });
  add('/settings', './routes/settings');
  return mounts;
}

module.exports = { buildDeps };
