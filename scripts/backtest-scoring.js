#!/usr/bin/env node
/**
 * Backtest of the AI scoring: re-score the creators of one market's work
 * log with today's llm-fit-review, then compare P1 / P2 / P3 with what each
 * creator really cost per user. Does the score say anything about cost?
 *
 *   node scripts/backtest-scoring.js [--market PK] [--work-log "PK Work Log.xlsx"]
 *       [--report migration/backtest-scoring-PK.md] [--raw migration/backtest-PK.csv]
 *
 * Population: every deal of the market's work-log import, plus the creators
 * the operator dropped from it (cost per user over the drop line), whose
 * channels are found by @handle or, with --work-log, from the video link in
 * their row. A creator without a YouTube channel cannot be scored and is
 * counted as such.
 *
 * Evidence: what the agent stored when it found the channel (description and
 * recent titles at that time, so nothing from after the deal leaks in);
 * channels it never stored are read from YouTube now.
 *
 * The report holds totals only. Per-creator rows (names, amounts) go to the
 * --raw file, which lives in the git-ignored migration/ folder.
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../server/config');
const { buildDeps } = require('../server/container');
const { listDeals } = require('../server/deals');
const { getRoiSettings } = require('../server/routes/deals');
const { candidatesByIds } = require('../server/channels');
const { readXlsx } = require('../server/xlsx-lite');
const { reviewCandidate, mapLimit, PROMPT_VERSION } = require('../server/llm-fit-review');
const { tierOf } = require('../server/priority');
const { fetchChannelEvidence } = require('../server/youtube-discovery');
const { scoreChannel } = require('../server/offerwall-fit');

const TARGET_CNY = 20;
const TIERS = ['P1', 'P2', 'P3'];

function args(argv) {
  const a = { market: 'PK', workLog: null, report: null, raw: null };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--market') a.market = argv[++i];
    else if (k === '--work-log') a.workLog = argv[++i];
    else if (k === '--report') a.report = argv[++i];
    else if (k === '--raw') a.raw = argv[++i];
    else throw new Error(`Unknown option ${k}`);
  }
  a.raw = a.raw || `migration/backtest-${a.market}.csv`;
  a.report = a.report || `migration/backtest-scoring-${a.market}.md`;
  return a;
}

const videoIdOf = (s) => (/(?:youtu\.be\/|[?&]v=|\/shorts\/)([\w-]{11})/.exec(s || '') || [])[1] || null;
const channelIdOf = (s) => (/\/channel\/(UC[\w-]{20,})/.exec(s || '') || [])[1] || null;

/** Spearman rank correlation (average ranks for ties). */
function spearman(xs, ys) {
  const rank = (v) => {
    const order = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(v.length);
    for (let i = 0; i < order.length;) {
      let j = i;
      while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
      for (let k = i; k <= j; k++) r[order[k][1]] = (i + j) / 2 + 1;
      i = j + 1;
    }
    return r;
  };
  const rx = rank(xs), ry = rank(ys);
  const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
  const mx = mean(rx), my = mean(ry);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < rx.length; i++) {
    num += (rx[i] - mx) * (ry[i] - my);
    dx += (rx[i] - mx) ** 2;
    dy += (ry[i] - my) ** 2;
  }
  return dx && dy ? num / Math.sqrt(dx * dy) : null;
}

/** One creator's real result, in CNY. */
function resultOf(d, rate) {
  const cost = (d.prepay_pkr || 0) + (d.paid_pkr || 0);
  const settled = !d.estimated && d.payments.length > 0;
  const perUser = d.users > 0 ? cost / d.users / rate : null;
  let outcome;
  if (!d.payments.length && !d.users) outcome = 'pending';
  else if (!d.users) outcome = 'no_users';
  else outcome = perUser <= TARGET_CNY ? 'profitable' : 'unprofitable';
  return { cost_cny: cost / rate, users: d.users || 0, per_user_cny: perUser, outcome, settled, estimated: !!d.estimated };
}

/** Two-sided p-value of a rank correlation, normal approximation (fine for n > 20). */
function pValue(rho, n) {
  if (rho == null || n < 4) return null;
  const z = Math.abs(rho) * Math.sqrt(n - 1);
  // erfc via Abramowitz–Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * (z / Math.SQRT2));
  const erfc = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-(z * z) / 2);
  return erfc;
}

function groupStats(list, scoreKey = 'score') {
  const s = { creators: list.length, settled: 0, users: 0, cost_cny: 0, profitable: 0, unprofitable: 0, no_users: 0, dropped: 0, estimated: 0 };
  for (const c of list) {
    if (c.estimated) s.estimated++;
    if (c.dropped) s.dropped++;
    if (!c.settled) continue;
    s.settled++;
    s.users += c.users;
    s.cost_cny += c.cost_cny;
    if (c.outcome in s) s[c.outcome]++;
  }
  s.per_user_cny = s.users ? s.cost_cny / s.users : null;
  s.mean_score = list.length ? list.reduce((a, c) => a + c[scoreKey], 0) / list.length : null;
  return s;
}

async function run(a, deps) {
  const { db, llm, youtube } = deps;
  if (!llm.isConfigured()) throw new Error('No LLM configured (OPENAI_API_KEY)');
  const settings = await getRoiSettings(db);
  const { deals, imports } = await listDeals(db);
  const imp = imports.filter(i => i.kind === 'deals' && i.options?.market === a.market).pop();
  if (!imp) throw new Error(`No ${a.market} work-log import found`);
  const rate = settings.rates[{ PK: 'PKR', IN: 'INR', BD: 'BDT' }[a.market]];

  // ---- who ----
  const creators = deals.filter(d => d.import_id === imp.id).map(d => ({
    name: d.name, channel_id: d.channel_id, dropped: false, ...resultOf(d, settings.rates[d.currency] || rate),
  }));
  const drop = imp.options?.drop;
  const sheet = a.workLog ? readXlsx(fs.readFileSync(a.workLog)).find(s => s.name === imp.sheet) || readXlsx(fs.readFileSync(a.workLog))[0] : null;
  const toResolve = [];
  for (const d of drop?.deals || []) {
    const c = {
      name: d.name, channel_id: null, dropped: true, settled: true, estimated: false,
      cost_cny: d.cost_pkr / (drop.rate || rate), users: d.users || 0, per_user_cny: d.per_user_cny,
      outcome: d.users ? 'unprofitable' : 'no_users',
    };
    const handle = String(d.name || '').replace(/^@/, '').toLowerCase();
    const hit = handle && (await db.queryOne("SELECT id FROM channels WHERE LOWER(url) LIKE '%/@' || ?", [handle]));
    if (hit) c.channel_id = hit.id;
    else if (sheet) {
      const link = String(sheet.rows.find(r => r.row === d.source_row)?.cells?.[4] || '');
      c.link_kind = videoIdOf(link) ? 'video' : channelIdOf(link) ? 'channel' : /t\.me\//.test(link) ? 'telegram'
        : /facebook\.com/.test(link) ? 'facebook' : /deleted/i.test(link) ? 'deleted' : 'other';
      if (c.link_kind === 'video') toResolve.push([c, videoIdOf(link)]);
      if (c.link_kind === 'channel') c.youtube_id = channelIdOf(link);
    }
    creators.push(c);
  }
  if (toResolve.length) {
    const map = await youtube.videoChannels(toResolve.map(([, v]) => v));
    for (const [c, v] of toResolve) c.youtube_id = map[v] || null;
  }

  // ---- evidence ----
  const stored = new Map((await candidatesByIds(db, creators.map(c => c.channel_id).filter(Boolean))).map(r => [r.id, r]));
  const fresh = [...new Set(creators.filter(c => !c.channel_id && c.youtube_id).map(c => c.youtube_id))];
  const live = new Map();
  if (fresh.length) {
    const info = await youtube.channels(fresh, ['snippet', 'statistics']);
    const ev = await fetchChannelEvidence(youtube, fresh);
    for (const it of info) {
      const s = it.snippet || {};
      const subscribers = Number(it.statistics?.subscriberCount) || 0;
      const videos = Number(it.statistics?.videoCount) || 0;
      const avgViews = videos ? Math.round((Number(it.statistics?.viewCount) || 0) / videos) : null;
      const country = (s.country || '').toUpperCase() || null;
      const fit = scoreChannel({ title: s.title, description: s.description, country, subscribers, avgViews }, { markets: [a.market] });
      live.set(it.id, {
        channel_name: s.title, channel_url: `https://www.youtube.com/channel/${it.id}`, country, subscribers, avg_views: avgViews,
        description: s.description || '', recent_titles: ev[it.id]?.titles || [], relevance_score: fit.score, fit_reasons: fit.reasons,
      });
    }
  }
  for (const c of creators) {
    c.candidate = c.channel_id ? stored.get(c.channel_id) : live.get(c.youtube_id) || null;
    if (c.candidate) {
      c.old_score = c.channel_id ? c.candidate.llm_score : null;
      c.old_tier = c.old_score == null ? null : tierOf(c.old_score);
    } else {
      c.unscorable = c.link_kind || 'no_channel';
    }
  }

  // ---- score ----
  const scorable = creators.filter(c => c.candidate);
  const complete = (x) => llm.complete({ ...x, purpose: 'backtest' });
  let errors = 0;
  await mapLimit(scorable, 4, async (c) => {
    try {
      const r = await reviewCandidate(c.candidate, { complete });
      c.score = r.score;
      c.tier = tierOf(r.score);
    } catch (e) {
      errors++;
      c.unscorable = `error: ${e.message}`;
    }
  });
  return { creators, imp, errors };
}

function report(a, { creators, imp, errors }, now = new Date()) {
  const scored = creators.filter(c => c.tier);
  const by = Object.fromEntries(TIERS.map(t => [t, groupStats(scored.filter(c => c.tier === t))]));
  const all = groupStats(scored);
  const old = Object.fromEntries(TIERS.map(t => [t, groupStats(scored.filter(c => c.old_tier === t), 'old_score')]));
  const withUsers = scored.filter(c => c.settled && c.users > 0);
  const rho = spearman(withUsers.map(c => c.score), withUsers.map(c => c.per_user_cny));
  const p = pValue(rho, withUsers.length);
  const win = scored.filter(c => c.settled && c.outcome === 'profitable');
  const lose = scored.filter(c => c.settled && c.outcome !== 'profitable');
  const meanScore = (l) => (l.length ? (l.reduce((x, c) => x + c.score, 0) / l.length).toFixed(1) : '-');
  const agree = scored.filter(c => c.old_tier).filter(c => c.old_tier === c.tier).length;
  const withOld = scored.filter(c => c.old_tier).length;
  const unscorable = creators.filter(c => !c.tier).reduce((m, c) => { const k = c.unscorable || 'unknown'; m[k] = (m[k] || 0) + 1; return m; }, {});
  const cny = (v) => (v == null ? '-' : `¥${v.toFixed(1)}`);
  const row = (label, s) => `| ${label} | ${s.creators} | ${s.settled} | ${s.users.toLocaleString('en-US')} | ${cny(s.per_user_cny)} | ${s.profitable} | ${s.unprofitable} | ${s.no_users} | ${s.dropped} | ${s.estimated} | ${s.mean_score == null ? '-' : s.mean_score.toFixed(1)} |`;
  const head = '| 档位 | 博主 | 已结算 | 用户 | 每用户成本 | ≤ ¥20 | > ¥20 | 零用户 | 被删 | 估算 | 平均分 |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|';

  return `# AI 打分回测：${a.market}

${now.toISOString().slice(0, 10)} 用 \`scripts/backtest-scoring.js\` 生成，提示词版本 \`${PROMPT_VERSION}\`。只列汇总，不列博主。

**问题**：AI 给的 P1 / P2 / P3，和博主真实的每用户成本有没有关系？

**做法**：工作记录里的 ${creators.length} 位博主（导入后保留的 ${creators.length - creators.filter(c => c.dropped).length} 位 + 运营因每用户成本过高删掉的 ${creators.filter(c => c.dropped).length} 位），用现在的 \`llm-fit-review\` 重新打分。频道内容用 Agent 当初找到频道时存下的简介和近期视频标题，不看合作之后的视频；当初没存的频道现读 YouTube。每用户成本只算已结算、非估算的博主（被删的按删除时记录的成本）。

**覆盖**：打上分 ${scored.length} 位；没打上 ${creators.length - scored.length} 位（${Object.entries(unscorable).map(([k, v]) => `${k} ${v}`).join('，') || '无'}）${errors ? `，其中 ${errors} 位是打分出错` : ''}。

## 按现在的打分分组

${head}
${TIERS.map(t => row(t, by[t])).join('\n')}
${row('合计', all)}

## 按当初的打分分组（同一批博主）

${head}
${TIERS.map(t => row(t, old[t])).join('\n')}

现在和当初的档位一致：${withOld ? `${agree} / ${withOld}（${Math.round((agree / withOld) * 100)}%）` : '-'}。

## 分数和成本

- 有用户的已结算博主 ${withUsers.length} 位，AI 分数和每用户成本的 Spearman 相关系数：**${rho == null ? '-' : rho.toFixed(2)}**（负数 = 分越高越便宜），p ≈ ${p == null ? '-' : p.toFixed(2)}（正态近似）${p != null && p >= 0.05 ? '，在这个样本量下不显著' : ''}。
- 每用户 ≤ ¥20 的博主平均 ${meanScore(win)} 分（${win.length} 位）；> ¥20 或零用户的平均 ${meanScore(lose)} 分（${lose.length} 位）。
`;
}

function rawCsv({ creators }) {
  const cols = ['name', 'dropped', 'estimated', 'settled', 'users', 'cost_cny', 'per_user_cny', 'outcome', 'old_score', 'old_tier', 'score', 'tier', 'unscorable'];
  const cell = (v) => (v == null ? '' : `"${String(typeof v === 'number' ? Math.round(v * 100) / 100 : v).replace(/"/g, '""')}"`);
  return [cols.join(','), ...creators.map(c => cols.map(k => cell(c[k])).join(','))].join('\n');
}

if (require.main === module) {
  const a = args(process.argv);
  const deps = buildDeps(loadConfig({ background: false }));
  run(a, deps).then((res) => {
    fs.mkdirSync(path.dirname(a.raw), { recursive: true });
    fs.writeFileSync(a.raw, rawCsv(res));
    fs.writeFileSync(a.report, report(a, res));
    console.log(`Report: ${a.report}\nPer creator (not for git): ${a.raw}`);
    deps.db.close();
  }).catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { run, report, spearman, pValue, resultOf, groupStats };
