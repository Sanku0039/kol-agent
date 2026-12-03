/**
 * Server entry: read .env, open the database, serve the API and the built
 * client, and start the background jobs (send queue, reply sync, schedule).
 */
require('dotenv').config({ quiet: true });
const { loadConfig } = require('./config');
const { buildDeps } = require('./container');
const { createApp } = require('./app');

function start(config = loadConfig(), overrides = {}) {
  const deps = buildDeps(config, overrides);
  const app = createApp(deps);
  const server = app.listen(config.port, () => {
    console.log(`[kol-agent] http://localhost:${config.port}${config.demo ? '  (demo mode)' : ''}`);
  });
  if (config.background && deps.startBackground) deps.startBackground();
  const stop = () => {
    server.close();
    deps.db.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return { app, server, deps };
}

if (require.main === module) start();

module.exports = { start };
