#!/usr/bin/env node
/**
 * Propose a scoring version and backtest it on a database, without the
 * server: the same code the Scoring page runs (scoring-proposals.js).
 *
 *   node scripts/scoring-backtest.js --db data/kol-agent.db --propose v4
 *   node scripts/scoring-backtest.js --db data/kol-agent.db --id 3 [--split 2026-11-01]
 *   node scripts/scoring-backtest.js --db data/kol-agent.db --id 3 --report-only   (rewrite the report, no model call)
 *
 * The database must be at the latest schema version already (run
 * scripts/migrate-db.js first). It is copied to data/backups/ before
 * anything is written. Nothing is approved here: that is a person's click on
 * the Scoring page. Keys come from this repository's .env; none is printed.
 *
 * The report holds real totals (deals, replies, users per ¥100): it is
 * written to the git-ignored migration/ folder and stays local.
 */
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });
process.env.KOL_BACKGROUND = 'false';
process.env.EMAIL_DRY_RUN = 'true';

const Database = require('better-sqlite3');
const { LATEST } = require('../server/migrations');

function args(argv) {
  const a = { db: null, propose: null, id: null, split: null, report: null, reportOnly: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--db') a.db = argv[++i];
    else if (k === '--propose') a.propose = argv[++i];
    else if (k === '--id') a.id = Number(argv[++i]);
    else if (k === '--split') a.split = argv[++i];
    else if (k === '--report') a.report = argv[++i];
    else if (k === '--report-only') a.reportOnly = true;
    else throw new Error(`Unknown option ${k}`);
  }
  if (!a.db || (!a.propose && !a.id)) throw new Error('Usage: node scripts/scoring-backtest.js --db <file> (--propose v4 | --id <proposal id>) [--split YYYY-MM-DD] [--report <file>]');
  if (a.propose && a.propose !== 'v4') throw new Error('--propose: only v4 (the agent drafts its own from the Scoring page)');
  return a;
}

const pp = (x) => (x == null ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(0)} 个百分点`);
const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(0)}%`);
const n2 = (x) => (x == null ? '—' : Number(x).toFixed(2));
const NAMES = { candidate: '提案（重新打分）', current: '当前版本（重新打分）', current_stored: '正在使用的分数（已存）', rule: '只用规则分' };

/** The backtest as a Markdown report (totals only: no creator, no single deal). */
function markdown(p, complete) {
  const b = p.backtest;
  const lines = [
    `# 评分提案回测：${p.version}`,
    '',
    `${b.generated_at.slice(0, 10)} 生成。提案：${p.title}（基于 ${p.base_version}，builder ${p.builder}）。只含汇总，不含博主。`,
    '',
    ...(complete ? [] : [`> **回测不完整**：${b.llm_unavailable ? `模型不可用（${b.llm_unavailable.code}），之后的调用已停止；` : ''}打分调用失败 提案 ${b.errors.candidate} 次、当前版本 ${b.errors.current} 次${b.errors.noise != null ? `、噪声重跑 ${b.errors.noise} 次` : ''}（上限是各自调用数的 5%）。下面的对比不能用来下结论，这个提案在重新回测前不能批准。`, '']),
    `- 切分日期 ${b.split_at}：之前的合作和首封邮件是分析集，之后的是检验集。合作的相关性看检验集；回复率只看回复数据完整的邮件，哪一半有就看哪一半。`,
    `- 收益指标：${b.value}；回复率：首封邮件发出后 ${b.reply_days} 天内的回复，只算 ${b.reply_days} 天窗口在回复记录截止时间之前结束的邮件。`,
    ...(b.replies_observed_until ? [`- 回复记录截止：${b.replies_observed_until.slice(0, 16).replace('T', ' ')}（UTC），${b.replies_observed_source === 'reply_sync' ? '来自每个发件邮箱最后一次同步成功的时间（取最早的）' : '没有每个发件邮箱的同步记录，用库里最新的一条发信或回复时间代替'}。`] : []),
    `- 频道 ${b.population.channels} 个：打分时保存的输入 ${b.population.inputs_saved} 个，用频道表里存的文本 ${b.population.inputs_from_channel_row} 个；没有视频标题 ${b.population.inputs_without_titles} 个。`,
    ...(b.population.inputs_refresh_unknown != null ? [`- 文本在结果之后有没有被刷新：可能刷新过 ${b.population.inputs_maybe_refreshed} 个（updated_at 晚于结果日期；分不出改的是简介还是只补了标题），没刷新 ${b.population.inputs_not_refreshed} 个，无法判断 ${b.population.inputs_refresh_unknown} 个（从旧应用迁移、之后没被写过的行没有 updated_at）。`] : [`- 结果之后可能被刷新 ${b.population.inputs_maybe_refreshed} 个。`]),
    ...(b.reply_completeness ? [`- **回复数据完整性（假设，未验证）**：回复率和 P1−P3 差距只用回复数据被视为完整的首封邮件；其余的单独列出作参考，不计入，也不作为批准依据。完整时间段（按发信日期）：${Object.entries(b.reply_completeness.declared || {}).map(([m, ps]) => `${m} ${ps.length ? ps.map(x => `${x.from} 至 ${x.to} 之前`).join('、') : '无'}`).join('；')}${Object.values(b.reply_completeness.live || {}).some(l => l.length) ? '；另有回复同步覆盖的时间段' : ''}。依据：${b.reply_completeness.basis || '—'}`] : []),
    `- 回测没有调用 YouTube。模型 ${b.model || '—'}，花费 $${n2(b.cost_usd)}（预估 $${n2(b.estimate_usd)}），失败调用：提案 ${b.errors.candidate}、当前版本 ${b.errors.current}${b.errors.noise != null ? `、噪声重跑 ${b.errors.noise}` : ''}。所有打分调用都关闭缓存。`,
    '',
  ];
  for (const half of ['test', 'analysis']) {
    const h = b.halves[half];
    lines.push(`## ${half === 'test' ? '检验集' : '分析集（参考）'}：${h.deals} 个已结算合作，${h.sent} 封首封邮件${h.sent_complete != null ? `（回复数据完整 ${h.sent_complete}、不完整 ${h.sent_incomplete}）` : '（这次回测还没有区分回复数据是否完整）'}，${h.channels} 个频道`, '');
    if (h.sent > 0 && h.sent_complete === 0) lines.push('> 这一半没有回复数据完整的邮件：下表的回复率一栏为空，只看下面"不完整，仅供参考"。', '');
    lines.push('| 打分方式 | Spearman（分数 vs 每 ¥100 用户）[95% CI] | P1 回复率 | P2 回复率 | P3 回复率 | 档位分布 P1 / P2 / P3 |', '|---|---|---|---|---|---|');
    for (const [k, s] of Object.entries(h.scorers)) {
      const sp = s.spearman_value;
      const rate = (t) => {
        const r = s.reply_by_tier[t];
        return r.sent ? `${pct(r.rate)}（${r.replied}/${r.sent}）[${pct(r.ci[0])}, ${pct(r.ci[1])}]` : '—';
      };
      lines.push(`| ${NAMES[k]} | ${sp.rho == null ? `—（n=${sp.n}）` : `${n2(sp.rho)} [${n2(sp.ci?.[0])}, ${n2(sp.ci?.[1])}]，n=${sp.n}`} | ${rate('P1')} | ${rate('P2')} | ${rate('P3')} | ${s.tiers.P1} / ${s.tiers.P2} / ${s.tiers.P3} |`);
    }
    lines.push('');
    const gapTxt = (g) => (g?.gap == null ? `—（P1 ${g?.p1?.sent ?? 0} 封、P3 ${g?.p3?.sent ?? 0} 封）` : `${pp(g.gap)} [${pp(g.ci?.[0])}, ${pp(g.ci?.[1])}]（P1 ${g.p1.replied}/${g.p1.sent}，P3 ${g.p3.replied}/${g.p3.sent}）`);
    if (h.scorers.candidate?.tier_gap) {
      lines.push(`### P1 回复率 − P3 回复率（只用回复数据完整的邮件，bootstrap 95% CI）`, '', '| 打分方式 | 差距 |', '|---|---|');
      for (const [k, sc] of Object.entries(h.scorers)) lines.push(`| ${NAMES[k]} | ${gapTxt(sc.tier_gap)} |`);
      const d = h.gap_vs_current;
      lines.push('', d?.diff == null ? '提案减当前版本：样本不够，算不出。' : `提案的差距减当前版本的差距：${pp(d.diff)} [${pp(d.diff_ci?.[0])}, ${pp(d.diff_ci?.[1])}]（同一批 ${d.n} 封完整邮件，配对 bootstrap）。`, '');
      if (h.sent_incomplete) {
        const di = h.gap_vs_current_incomplete;
        lines.push(`### 不完整，仅供参考（${h.sent_incomplete} 封，不计入、不作批准依据）`, '', '| 打分方式 | P1 回复率 | P3 回复率 |', '|---|---|---|');
        for (const [k, sc] of Object.entries(h.scorers)) {
          const r = (t) => { const x = sc.reply_by_tier_incomplete?.[t]; return x?.sent ? `${pct(x.rate)}（${x.replied}/${x.sent}）` : '—'; };
          lines.push(`| ${NAMES[k]} | ${r('P1')} | ${r('P3')} |`);
        }
        lines.push('', di?.diff == null ? '' : `提案的 P1−P3 差距减当前版本的：${pp(di.diff)} [${pp(di.diff_ci?.[0])}, ${pp(di.diff_ci?.[1])}]（仅供参考）。`, '');
      }
    }
  }
  const a = b.agreement;
  const kap = (x) => (x.kappa == null ? '—' : n2(x.kappa));
  lines.push('## 和当前版本逐个频道比较', '',
    `${a.channels} 个频道两边都打上分：档位相同 ${pct(a.same_tier)}（随机就能达到 ${pct(a.chance_agreement)}），Cohen's kappa ${kap(a)}；平均 |Δ分| ${n2(a.mean_abs_diff)}，平均 Δ ${n2(a.mean_diff)}，最大 |Δ| ${a.max_abs_diff ?? '—'}。`, '',
    '| 当前 → 提案 | 频道数 |', '|---|---:|',
    ...Object.entries(a.tier_moves).sort().map(([k, v]) => `| ${k} | ${v} |`), '');
  if (b.noise) {
    const z = b.noise;
    lines.push('## 噪声底线：同一输入把当前版本跑两次', '',
      `按正在使用的档位比例抽 ${z.sample} 个频道（${Object.entries(z.by_stratum).map(([k, v]) => `${k} ${v}`).join('，')}），用 ${z.version} 在同样的输入上再打一次分（关闭缓存），和“当前版本（重新打分）”那一遍比较。`, '',
      `${z.channels} 个频道两遍都打上分：档位相同 ${pct(z.same_tier)}（随机 ${pct(z.chance_agreement)}），kappa ${kap(z)}；平均 |Δ分| ${n2(z.mean_abs_diff)}，最大 |Δ| ${z.max_abs_diff ?? '—'}。`, '',
      `提案和当前版本的差别（kappa ${kap(a)}），要明显低于当前版本和它自己的差别（kappa ${kap(z)}），才说明提示词本身带来了变化。`, '');
  }
  lines.push('## 说明', '', ...b.notes.map(x => `- ${x}`),
    `- 已存分数的版本：${b.stored_versions.map(v => `${v.version} ${v.n}`).join('，')}`, '');
  return lines.join('\n');
}

async function main() {
  const a = args(process.argv);
  const file = path.resolve(a.db);
  const raw = new Database(file, { readonly: true });
  const version = raw.pragma('user_version', { simple: true });
  raw.close();
  if (version !== LATEST) throw new Error(`${file} is at version ${version}, not ${LATEST}: run scripts/migrate-db.js first`);
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY missing in .env');

  const { loadConfig } = require('../server/config');
  const { buildDeps } = require('../server/container');
  const sp = require('../server/scoring-proposals');
  const config = loadConfig({ background: false, emailDryRun: true });
  config.dbPath = file;
  const deps = buildDeps(config);
  const { db } = deps;
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15);
  const bk = path.join(path.dirname(file), 'backups', `${path.basename(file, '.db')}-pre-scoring-backtest-${stamp}.db`);
  fs.mkdirSync(path.dirname(bk), { recursive: true });
  db.raw.exec(`VACUUM INTO '${bk.replace(/'/g, "''")}'`);
  console.log('backup', path.basename(bk));
  console.log(`LLM monthly cap $${deps.llm.monthlyCap}, spent this month $${(await deps.llm.monthSpend()).toFixed(4)}`);

  let p;
  if (a.propose === 'v4') {
    const v4 = sp.v4Proposal();
    p = (await sp.listProposals(db)).find(x => x.version === v4.version) || await sp.createProposal(db, v4, { author: 'human' });
    console.log(`proposal #${p.id} ${p.version} (${p.status})`);
  } else {
    p = await sp.getProposal(db, a.id);
    if (!p) throw new Error(`No proposal #${a.id}`);
  }
  if (a.reportOnly && !p.backtest) throw new Error('No backtest stored yet');
  const t0 = Date.now();
  const done = a.reportOnly ? p : await sp.runBacktest(deps, p.id, { splitAt: a.split, log: (m) => console.log(`  ${m} (${Math.round((Date.now() - t0) / 1000)}s)`) });
  if (done.aborted) {
    // The earlier backtest (and its report file) stay as they were.
    console.log(`ABORTED: model unavailable (${done.aborted.llm_unavailable.code}); the earlier backtest is kept, report not rewritten. Spent $${done.aborted.cost_usd}.`);
    db.close();
    return;
  }
  const out = a.report || path.join(ROOT, 'migration', `scoring-backtest-${done.version}.md`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, markdown(done, sp.backtestComplete(done.backtest)));
  console.log(`status ${done.status}; report ${path.relative(ROOT, out)} (local only)`);
  db.close();
}

if (require.main === module) main().catch(e => { console.error('FAILED', e.code || '', e.message); process.exit(1); });

module.exports = { markdown };

