/**
 * Builds everything the server needs from a config. index.js (the real
 * server), demo.js and the route tests all go through here; tests swap in
 * fakes by passing them in `overrides`.
 */
const { openDb } = require('./db');
const { createAuth } = require('./auth');
const { createSecrets } = require('./secrets');
const { createLlm } = require('./llm');
const { createQuota, keyIdOf } = require('./youtube-quota');
const { createYouTube } = require('./youtube');
const { createMailer } = require('./mailer');
const { createTasks } = require('./tasks');
const work = require('./channel-work');
const { saveContacts } = require('./outreach');
const { startSendQueue } = require('./send-queue');
const { startReplySync } = require('./reply-sync');
const { startScheduler, agentQuotaCap } = require('./agent');
const { startSnapshotScheduler } = require('./roi-snapshots');

function buildDeps(config, overrides = {}) {
  const db = overrides.db || openDb(config.dbPath);
  const quota = overrides.quota || createQuota({
    db, dailyLimit: config.youtube.dailyQuota, cap: () => agentQuotaCap(db), keyId: keyIdOf(config.youtube.apiKey, config.youtube.keyLabel),
  });
  const secrets = overrides.secrets || createSecrets(config.mailboxKey);
  const deps = {
    config,
    db,
    auth: overrides.auth || createAuth({ email: config.admin.email, password: config.admin.password, negotiator: config.demo ? null : config.negotiator, secret: config.sessionSecret }),
    secrets,
    llm: overrides.llm || createLlm({ config, db }),
    quota,
    youtube: overrides.youtube || createYouTube({ apiKey: config.youtube.apiKey, quota }),
    mailer: overrides.mailer || createMailer({ config, db, secrets }),
    tasks: overrides.tasks || createTasks(),
    stageQueue: overrides.stageQueue || require('./stage-queue').createStageQueue(db),
    ...overrides,
  };
  // Shared channel work: the Discovery and Outreach routes and the Agent all
  // read a channel's public text the same way, and keep the contacts in it.
  deps.enrich = (rows) => work.enrichChannels(deps, rows, { onEvidence: (row, ev) => saveContacts(db, row.id, ev) });
  deps.reviewChannels = (rows, opts) => work.reviewChannels(deps, rows, opts);
  deps.refreshQueue = overrides.refreshQueue || ((rows,now) => require('./queue-review').refreshQueue(deps,rows,now));
  deps.startBackground = () => {
    const stops = [startSendQueue(deps), startReplySync(deps), startScheduler(deps), startSnapshotScheduler(deps), require('./policy-notices').start(deps), require('./cost-policy').start(deps), require('./channel-growth').start(deps)];
    stops.push(require('./decline-review').start(deps));
    return () => stops.forEach(s => s());
  };
  deps.routes = buildRoutes(deps);
  return deps;
}

function buildRoutes(deps) {
  const mounts = [];
  const add = (path, file) => mounts.push({ path, router: require(file)(deps) });
  add('/settings', './routes/settings');
  add('/discovery', './routes/discovery');
  add('/outreach', './routes/outreach');
  add('/agent', './routes/agent');
  add('/creators', './routes/creators');
  add('/deals', './routes/deals');
  add('/analytics', './routes/analytics');
  add('/scoring', './routes/scoring');
  add('/decisions', './routes/decisions');
  return mounts;
}

module.exports = { buildDeps };
