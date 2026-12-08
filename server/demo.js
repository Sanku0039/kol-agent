/**
 * `npm run demo`: the whole app on made-up data, with no keys and no .env.
 *
 * An in-memory database is filled by driving the real code: agent runs
 * against a fake YouTube and a fake LLM (server/demo-data.js), then sends,
 * replies and deal stages laid out over the past three weeks, a work log
 * and a weekly export imported through the real ROI import. Nothing leaves
 * the machine: mail is a dry run and both fakes answer locally.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { loadConfig, ROOT } = require('./config');
const { openDb } = require('./db');
const { createQuota, pacificDay } = require('./youtube-quota');
const { createYouTube } = require('./youtube');
const { createLlm } = require('./llm');
const { buildDeps } = require('./container');
const { createApp } = require('./app');
const { newId } = require('./util');
const { setSetting } = require('./settings');
const agent = require('./agent');
const out = require('./outreach');
const deals = require('./deals');
const priority = require('./priority');
const { listCandidates } = require('./channels');
const { xlsxFromRows } = require('./xlsx-write');
const { buildPool, youtubeFetch, llmFetch, rng, pick, between } = require('./demo-data');

const DAY = 86400000;
const DEMO_LOGIN = { email: 'demo@kol-agent.test', password: 'demo-only' };
const SENDERS = { PK: 'pk.outreach@demo-kol.test', IN: 'in.outreach@demo-kol.test', BD: 'bd.outreach@demo-kol.test' };
const RATES = { PKR: 41, INR: 12, BDT: 17 };
const iso = (ms) => new Date(ms).toISOString();
const ymd = (ms) => iso(ms).slice(0, 10);

function demoConfig(env = process.env) {
  return loadConfig({
    demo: true,
    dbPath: ':memory:',
    admin: DEMO_LOGIN,
    sessionSecret: crypto.randomBytes(24).toString('hex'),
    mailboxKey: crypto.randomBytes(32).toString('base64'),
    youtube: { apiKey: 'demo', dailyQuota: 10000 },
    llm: { apiKey: 'demo', baseUrl: 'http://llm.demo.invalid/v1', model: 'deepseek-chat' },
    smtp: { host: 'smtp.demo.invalid', port: 465, user: SENDERS.PK, pass: 'demo' },
    emailDryRun: true,
    background: false,
  }, { PORT: env.PORT });
}

function demoDeps(config) {
  const db = openDb(':memory:');
  const quota = createQuota({ db, dailyLimit: config.youtube.dailyQuota, cap: () => agent.agentQuotaCap(db) });
  const pool = buildPool();
  return buildDeps(config, {
    db,
    quota,
    youtube: createYouTube({ apiKey: 'demo', quota, fetchImpl: youtubeFetch(pool) }),
    llm: createLlm({ config, db, fetchImpl: llmFetch(), retryDelayMs: 0 }),
  });
}

// ---- Seeding ----------------------------------------------------------------

/** Move everything one run produced back to `at` (ms). */
async function backdate(db, runId, at, ledgerFrom) {
  const run = await db.queryOne('SELECT search_id FROM agent_runs WHERE id = ?', [runId]);
  const ids = (await db.query('SELECT channel_id FROM search_hits WHERE search_id = ? AND was_new = 1', [run.search_id])).rows.map(r => r.channel_id);
  const t = iso(at);
  await db.exec('UPDATE agent_runs SET created_at = ?, finished_at = ? WHERE id = ?', [t, iso(at + 4 * 60000), runId]);
  await db.exec('UPDATE searches SET created_at = ?, finished_at = ? WHERE id = ?', [t, iso(at + 60000), run.search_id]);
  await db.exec('UPDATE llm_ledger SET at = ? WHERE id > ?', [iso(at + 2 * 60000), ledgerFrom]);
  await db.exec('UPDATE quota_ledger SET day = ?, at = ? WHERE run_id = ?', [pacificDay(new Date(at)), t, runId]);
  await db.exec('UPDATE keyword_changes SET created_at = ? WHERE run_id = ?', [t, runId]);
  if (!ids.length) return ids;
  const inList = ids.map(() => '?').join(',');
  await db.exec(`UPDATE channels SET created_at = ?, found_at = ? WHERE id IN (${inList})`, [t, t, ...ids]);
  await db.exec(`UPDATE channel_contacts SET checked_at = ? WHERE channel_id IN (${inList})`, [t, ...ids]);
  await db.exec(`UPDATE scores SET scored_at = ? WHERE channel_id IN (${inList})`, [t, ...ids]);
  await db.exec(`UPDATE score_history SET scored_at = ? WHERE channel_id IN (${inList})`, [t, ...ids]);
  await db.exec(`UPDATE emails SET created_at = ?, updated_at = ? WHERE channel_id IN (${inList})`, [t, t, ...ids]);
  return ids;
}

const REPLIES = {
  willing: [
    'Hi, thanks for reaching out. Yes I am interested, please message me on WhatsApp so we can talk.',
    'Hello! I can make a video about your app. Let us discuss on Telegram.',
    'Interested. Send me more info on WhatsApp please.',
  ],
  question: ['Hi, can you share more details about the app first? What is it exactly?'],
  decline: ['Thanks but not interested at the moment.'],
};

// Made-up rates by AI priority, so the funnel shows P1 converting best.
// Applied as exact shares (every n-th email), not coin flips: with a few
// dozen emails, coin flips can make P3 look best.
const RATES_BY_TIER = {
  P1: { reply: 0.55, willing: 0.8, coop: 0.85 },
  P2: { reply: 0.35, willing: 0.65, coop: 0.6 },
  P3: { reply: 0.12, willing: 0.35, coop: 0.3 },
};
const counters = new Map();
/** True for exactly `rate` of the calls with the same key. */
function share(key, rate) {
  const n = counters.get(key) || 0;
  counters.set(key, n + 1);
  return Math.floor((n + 1) * rate) > Math.floor(n * rate);
}

/** Sends, replies and the two hand-ticked stages for one run's emails. */
async function playOutEmails(db, ids, at, market, senderKey, r) {
  if (!ids.length) return;
  const tier = new Map(priority.rankCandidates(await listCandidates(db)).map(c => [c.id, c.priority]));
  const rows = (await db.query(
    `SELECT id, channel_id, to_email, subject FROM emails WHERE channel_id IN (${ids.map(() => '?').join(',')}) AND status IN ('draft', 'scheduled')`,
    ids
  )).rows;
  for (const e of rows) {
    const p = RATES_BY_TIER[tier.get(e.channel_id)] ? tier.get(e.channel_id) : 'P3';
    const odds = RATES_BY_TIER[p];
    if (r() < 0.04) {
      await db.exec("UPDATE emails SET status = 'failed', error = 'Bounced: address not found', attempts = 1, sender_key = ? WHERE id = ?", [senderKey, e.id]);
      continue;
    }
    const sentAt = at + DAY * 0.5 + r() * DAY;
    await db.exec(
      "UPDATE emails SET status = 'sent', sender_key = ?, sent_at = ?, scheduled_at = ?, attempts = 1, smtp_message_id = ? WHERE id = ?",
      [senderKey, iso(sentAt), iso(sentAt), `<demo-${e.id}@demo-kol.test>`, e.id]
    );
    if (!share(`${p}.reply`, odds.reply)) continue;
    const intent = share(`${p}.willing`, odds.willing) ? 'willing' : r() < 0.6 ? 'question' : 'decline';
    const replyAt = sentAt + DAY * (0.3 + r() * 2);
    if (replyAt > Date.now()) continue;
    const text = pick(r, REPLIES[intent]);
    const analysis = {
      intent,
      summary_zh: intent === 'willing' ? '愿意合作，让我们加 WhatsApp 细聊' : intent === 'question' ? '想先了解细节' : '暂时不合作',
      their_contacts: { whatsapp: [], telegram: [] },
      model: 'deepseek-chat',
    };
    await db.exec("UPDATE emails SET status = 'replied', reply_at = ?, reply_text = ?, reply_analysis = ? WHERE id = ?",
      [iso(replyAt), text, JSON.stringify(analysis), e.id]);
    await db.exec(
      "INSERT INTO replies (id, email_id, direction, from_email, to_email, subject, body, message_id, received_at) VALUES (?, ?, 'in', ?, ?, ?, ?, ?, ?)",
      [newId(), e.id, e.to_email, SENDERS[market], `Re: ${e.subject}`, text, `<reply-${e.id}@demo-creators.test>`, iso(replyAt)]
    );
    await db.exec("INSERT INTO llm_ledger (at, purpose, model, input_tokens, output_tokens, cost_usd) VALUES (?, 'reply', 'deepseek-chat', 640, 70, ?)",
      [iso(replyAt + 600000), (640 * 0.27 + 70 * 1.1) / 1e6]);
    if (intent !== 'willing' || !share(`${p}.contacted`, 0.9)) continue;
    const contactedAt = replyAt + DAY * (0.2 + r());
    const cooperatedAt = share(`${p}.coop`, odds.coop) ? contactedAt + DAY * (1 + r() * 2) : null;
    await db.exec('UPDATE emails SET contacted_at = ?, cooperated_at = ? WHERE id = ?',
      [contactedAt < Date.now() ? iso(contactedAt) : null, cooperatedAt && cooperatedAt < Date.now() ? iso(cooperatedAt) : null, e.id]);
  }
}

/** "11.7——4100（20people+100share earning）" lines, one per settled week. */
function settlementLines(dealDate, weeks, r, { rate, cnyPerUser }) {
  const lines = [];
  let people = 0;
  for (let k = 1; k <= weeks; k++) {
    const d = new Date(dealDate.getTime() + 7 * k * DAY);
    const inc = between(r, 8, 45);
    people += inc;
    const amount = Math.round((inc * cnyPerUser * rate * (0.55 + r() * 0.3)) / 10) * 10;
    lines.push(`${d.getUTCMonth() + 1}.${d.getUTCDate()}——${amount}（${people}people+${between(r, 20, 200)}share earning）`);
  }
  return lines.join('\n');
}

async function seedDeals(db, now, r) {
  // Deals for the creators ticked "cooperated", entered by hand…
  const coop = (await db.query(
    'SELECT e.channel_id, e.cooperated_at, c.country FROM emails e JOIN channels c ON c.id = e.channel_id WHERE e.cooperated_at IS NOT NULL ORDER BY e.cooperated_at'
  )).rows;
  const weeklyRows = [['APP ID', 'Effective payment date and amount']];
  let n = 0;
  for (const c of coop) {
    const appId = `DM${2000 + ++n}`;
    const currency = { PK: 'PKR', IN: 'INR', BD: 'BDT' }[c.country] || 'PKR';
    const rate = RATES[currency];
    const prepayCny = between(r, 50, 140);
    const dealDate = new Date(c.cooperated_at);
    await deals.createDeal(db, { channelId: c.channel_id, appId, dealDate: ymd(dealDate.getTime()), prepay: Math.round(prepayCny * rate / 100) * 100 });
    const weeks = Math.min(4, Math.floor((now - dealDate.getTime()) / (7 * DAY)));
    if (weeks > 0) weeklyRows.push([appId, settlementLines(dealDate, weeks, r, { rate, cnyPerUser: between(r, 6, 26) })]);
  }
  // …and their weekly settlements, from the weekly export.
  if (weeklyRows.length > 1) {
    const csv = weeklyRows.map(row => row.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    await deals.importWeekly(db, { fileName: 'weekly-demo.csv', buffer: Buffer.from(csv), apply: true });
  }

  // A work log of earlier deals (before the agent), some not settled yet:
  // those get an estimate, flagged as such.
  const log = [['make deal date', 'name', 'APP ID', 'Whether to pay for the cooperation', 'link', 'pre pay-money', 'exposure', 'Effective payment date and amount']];
  const lr = rng('demo-log');
  for (let i = 1; i <= 16; i++) {
    const dealDate = new Date(now - between(lr, 35, 95) * DAY);
    const name = `${pick(lr, ['Kamai', 'Paisa', 'Rozgar', 'Smart'])} ${pick(lr, ['Studio', 'Center', 'Point', 'Tips'])} ${String(between(lr, 1, 99)).padStart(2, '0')}`;
    const settled = i <= 12;
    const lines = settled ? settlementLines(dealDate, between(lr, 3, 6), lr, { rate: 41, cnyPerUser: between(lr, 8, 32) }) : '';
    log.push([ymd(dealDate.getTime()), name, `LG${1000 + i}`, 'yes', '', String(Math.round(between(lr, 2500, 6000) / 100) * 100), '', lines]);
  }
  await deals.importDeals(db, { fileName: 'work-log-demo.xlsx', buffer: xlsxFromRows(log), market: 'PK', estimate: true, today: ymd(now) });
  await deals.linkDeals(db);
}

async function seed(deps, now = Date.now()) {
  const { db, secrets } = deps;
  counters.clear();
  const r = rng('demo-seed');
  // Every demo run is recorded with lineage, so the analysis counts them all.
  await setSetting(db, 'lineage', { since: iso(now - 30 * DAY) });
  // Made-up replies, all of them "read": every mailbox's period is declared complete.
  const whole = { complete: [{ from: iso(now - 400 * DAY).slice(0, 10), to: iso(now + DAY).slice(0, 10) }], note: 'demo data' };
  await setSetting(db, 'reply_completeness', { assumption: true, basis: 'demo data: every made-up reply counts', decided_at: iso(now), mailboxes: { PK: whole, IN: whole, BD: whole } });

  // Two saved Gmails (dry run: they never log in) plus the one in "env".
  const mailbox = {};
  for (const m of ['IN', 'BD']) {
    mailbox[m] = newId();
    await db.exec("INSERT INTO mailboxes (id, email, from_name, credentials, status, verified_at, created_at) VALUES (?, ?, 'Demo Partnerships', ?, 'active', ?, ?)",
      [mailbox[m], SENDERS[m], secrets.encrypt({ user: SENDERS[m], pass: 'demo' }), iso(now - 25 * DAY), iso(now - 25 * DAY)]);
  }
  const senderKey = { PK: 'env', IN: mailbox.IN, BD: mailbox.BD };
  await out.saveOutreachSettings(db, {
    brief: {
      app_name: 'DemoEarn',
      product: 'a simple task app where users complete short tasks and earn real money',
      ask: 'one dedicated video about DemoEarn, with our download link in the video description',
      sender_name: 'Sam',
      sender_title: 'DemoEarn Partnerships',
      contact_whatsapp: '+92 300 0000000',
      contact_telegram: 'demoearn_team',
    },
    sender_by_market: senderKey,
    auto_send: true,
    first_batch_sent: true,
  });

  // Runs over the last three weeks; the newest one waits for a person.
  // The keyword agent is on from the fourth run (an A/B split from then on).
  const plan = [
    { market: 'PK', daysAgo: 20, trigger: 'manual' },
    { market: 'IN', daysAgo: 17, trigger: 'manual' },
    { market: 'BD', daysAgo: 14, trigger: 'scheduled' },
    { market: 'PK', daysAgo: 11, trigger: 'scheduled' },
    { market: 'IN', daysAgo: 8, trigger: 'scheduled' },
    { market: 'BD', daysAgo: 5, trigger: 'scheduled' },
    { market: 'PK', daysAgo: 1, trigger: 'manual' },
  ];
  for (const [i, p] of plan.entries()) {
    const last = i === plan.length - 1;
    if (last) await out.saveOutreachSettings(db, { auto_send: false });
    await agent.saveAgentSettings(db, { market: p.market, keywords: null, max_new: 12, keyword_agent_enabled: i >= 3 });
    const ledgerFrom = (await db.queryOne('SELECT COALESCE(MAX(id), 0) AS id FROM llm_ledger')).id;
    const snapFrom = (await db.queryOne('SELECT COALESCE(MAX(id), 0) AS id FROM roi_snapshots')).id;
    const run = await agent.startRun(deps, p.trigger);
    await run.done;
    const at = now - p.daysAgo * DAY - between(r, 1, 5) * 3600000;
    const ids = await backdate(db, run.id, at, ledgerFrom);
    await db.exec('UPDATE roi_snapshots SET created_at = ? WHERE id > ?', [iso(at), snapFrom]);
    if (!last) await playOutEmails(db, ids, at, p.market, senderKey[p.market], r);
  }
  await agent.saveAgentSettings(db, { market: 'PK', keywords: null, max_new: 30 });
  await seedDeals(db, now, r);
  // The weekly ROI analysis, frozen once so the API has a snapshot to show.
  await require('./roi-snapshots').createSnapshot(db, { trigger: 'weekly', now: new Date(now) });
  // The first scoring proposal (escape untrusted input), backtested on the
  // demo's stored text: it waits on the Scoring page for a person to approve.
  const sp = require('./scoring-proposals');
  const v4 = await sp.createProposal(db, sp.v4Proposal(), { author: 'human' });
  await sp.runBacktest(deps, v4.id, { now: new Date(now) });
}

// ---- Start --------------------------------------------------------------------

function ensureClientBuilt(config) {
  if (fs.existsSync(path.join(config.clientDist, 'index.html'))) return;
  console.log('[demo] building the client once (npm run build)…');
  execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
}

async function startDemo({ port, build = true } = {}) {
  const config = demoConfig();
  if (port !== undefined) config.port = port;
  if (build) ensureClientBuilt(config);
  const deps = demoDeps(config);
  await seed(deps);
  const app = createApp(deps);
  const server = await new Promise(resolve => {
    const s = app.listen(config.port, () => resolve(s));
  });
  // Sending (dry run) and the daily schedule work; there is no inbox to read.
  const { startSendQueue } = require('./send-queue');
  const stops = [startSendQueue(deps), agent.startScheduler(deps)];
  return {
    server,
    deps,
    url: `http://localhost:${server.address().port}`,
    stop: () => { stops.forEach(s => s()); server.close(); deps.db.close(); },
  };
}

if (require.main === module) {
  startDemo().then(({ url, stop }) => {
    console.log(`\n  KOL Agent demo: ${url}`);
    console.log(`  Log in with ${DEMO_LOGIN.email} / ${DEMO_LOGIN.password} (also shown on the login page)`);
    console.log('  Made-up data, no keys, nothing is sent.\n');
    process.on('SIGINT', () => { stop(); process.exit(0); });
  }).catch(e => {
    console.error('[demo] failed to start:', e);
    process.exit(1);
  });
}

module.exports = { startDemo, demoConfig, demoDeps, seed, DEMO_LOGIN };
