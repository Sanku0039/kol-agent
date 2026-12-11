#!/usr/bin/env node
/** Prints how much is still to do today: emails queued for today or earlier, plus agent runs in progress. Read-only. */
const path = require('path');
const { openDb } = require('../server/db');

const db = openDb(process.argv[2] || path.join(__dirname, '../data/kol-agent.db'), { migrate: false });
const today = new Date().toISOString().slice(0, 10);
const n = (sql, ...a) => db.raw.prepare(sql).get(...a).n;
console.log(
  n("SELECT COUNT(*) AS n FROM emails WHERE status = 'sending' OR (status = 'scheduled' AND substr(scheduled_at, 1, 10) <= ?)", today)
  + n("SELECT COUNT(*) AS n FROM agent_runs WHERE status = 'running' AND substr(created_at, 1, 10) = ?", today)
);
db.close();
