import React, { useEffect, useState } from 'react';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { BlindAdmin, LossControls, Forecast, forecastFields } from './Negotiations';
import {PaymentDesk,PaymentAccount} from './PaymentDesk';
import {QualityControls,QualityAdvice,QualityObservation} from './UserQuality';
import TrackPanel, { trackName } from './TrackPanel';
import './decisions.css';

const money = n => n == null ? '—' : '¥' + (n / 100).toFixed(2);
const cents = n => Math.round(Number(n) * 100);
const percent = n => n == null ? '—' : (100 * n).toFixed(2) + '%';
const primary = 'btn btn-primary btn-sm';
const secondary = 'btn btn-secondary btn-sm';
const danger = 'btn btn-danger btn-sm';

const holds = ['reconciliation','reply_decline','loss_cap','blind','track_budget','pilot_budget','reserve','reserve_budget','promotion_warning', 'paused', 'rejected', 'cost_hold', 'monthly_cap', 'creator_cost'];

function Controls({ data, act, t }) {
  const { rule, results, holds: incidents, notices, lark } = data.policy;
  const unit = data.goal === 'growth' ? t('获客成本', 'Cost per activation') : t('有效千次播放成本', 'Cost per 1,000 views');
  function configure(e) {
    e.preventDefault();
    const f = new FormData(e.target);
    act({ action: 'limits', monthly_cap: cents(f.get('cap')), unit_limit: cents(f.get('limit')), min_creators: Number(f.get('n')) });
  }
  const scope = key => key === 'loss' ? t('亏损','Loss') : key === 'all' ? t('整体', 'Overall') : key === 'budget' ? t('预算', 'Budget') : key.replace('>', ' → ');
  const level = { small: t('小', 'Small'), medium: t('中', 'Medium'), large: t('大', 'Large'), critical: t('紧急', 'Urgent') };
  return <>
    <section className="card">
      <h3 className="section-title">{unit} · {data.market}</h3>
      <p className="section-hint">{t('按签约月份统计。结算前预留报价和累计实付中较高的金额。保存后启用本目标的风控与权重自动更新。', 'Grouped by signing month. Reserve the larger of quote and payments until settlement. Saving enables controls and automatic ranking updates.')}</p>
      <form className="dc-line" onSubmit={configure}>
        <label>{t('每月预算', 'Monthly cap')} ¥ <input className="form-input" type="number" name="cap" required min="0.01" step="0.01" defaultValue={rule ? rule.monthly_cap / 100 : ''} /></label>
        <label>{t('单位成本上限', 'Cost limit')} ¥ <input className="form-input" type="number" name="limit" required min="0.01" step="0.01" defaultValue={rule ? rule.unit_limit / 100 : ''} /></label>
        <label>{t('组内最少博主数', 'Min. creators per group')} <input className="form-input" type="number" name="n" required min="2" max="10000" step="1" defaultValue={rule?.min_creators ?? 5} /></label>
        <button className={primary}>{t('保存风控规则', 'Save controls')}</button>
      </form>
      {rule && <>
        <progress max={rule.monthly_cap} value={Math.min(rule.reserved, rule.monthly_cap)} />
        <p className="dc-stats">{rule.month} · {t('累计实付', 'Paid')} {money(rule.spent)} · {t('已占用', 'Reserved')} {money(rule.reserved)} · {t('可用', 'Available')} {money(rule.remaining)}</p>
      </>}
      {incidents.map(h => <form className="dc-creator dc-line" key={h.id} onSubmit={e => {
        e.preventDefault();
        act({ action: 'resume_cost', id: h.id, note: new FormData(e.target).get('note') });
      }}>
        <strong className="dc-risk">{scope(h.scope)} · {t('暂停新增合作', 'New commitments on hold')}</strong>
        <span>{money(h.evidence.unit_cost ?? h.evidence.reserved)} / {money(h.evidence.limit)}</span>
        <input required className="form-input dc-note" name="note" placeholder={t('记录复核与恢复原因', 'Reason for restart')} />
        <button className={secondary}>{t('复核后恢复', 'Resume after review')}</button>
      </form>)}
    </section>
    {data.payments && <PaymentDesk data={data} act={act} t={t}/>}
    <LossControls data={data} act={act} t={t}/>
    {!!data.failure_learning?.proposals.length && <div>
      <h3>{t('失败样本复盘','Failure review')}</h3>
      {data.failure_learning.proposals.map(p=><p key={p.key}>{p.track} · {p.tier} · {p.keyword} · {p.weak}/{p.creators} {t('位博主超线，同赛道试投其他搜索词','creators above limit. Pilot alternative keywords in this track.')}</p>)}
    </div>}
    {data.failure_learning?.pilots.map(p=><p key={p.cohort}>{p.signal.keyword} · {t('替代搜索词试投','Alternative keyword pilot')} · {p.settled}/{p.count}
      {' · '}{({expired:t('依据已失效，停止新增试投','Evidence expired, enrollment closed'),pending:t('待结算','Pending'),passed:t('达标','Passed'),failed:t('未达标','Failed'),inconclusive:t('归因待核实','Inconclusive')})[p.status]}
      {' · '}{money(p.cost)} · {p.users} {t('有效用户','activations')}</p>)}
    <QualityControls data={data} act={act} t={t}/>
    <section className="card">
      <h3 className="section-title">{t('近 90 天已结算合作', 'Settlements in the last 90 days')}</h3>
      {!results.length && <p className="section-hint">{t('设置规则后，在这里查看同期分组数据。', 'Set limits to see comparable cohorts here.')}</p>}
      {results.map(r => <div className="dc-creator dc-line" key={r.weeks + r.scope}>
        <b>{scope(r.scope)}</b> {r.weeks} {t('周', 'weeks')} · {r.n} {t('位博主', 'creators')} · {money(r.cost)} / {r.results}
        <span>{unit} {r.results ? money(r.unit_cost) : t('暂无转化', 'No results')}</span>
      </div>)}
    </section>
    <section className="card">
      <h3 className="section-title">{t('变更与告警', 'Updates & alerts')}</h3>
      <p className="section-hint">{lark ? t('个人 Lark 通知已配置', 'Personal Lark notifications configured') : t('个人 Lark 未启用。事件保存在本地。', 'Personal Lark is off. Events are stored locally.')}</p>
      {notices.map(n => <div className="dc-creator dc-line" key={n.id}>
        <b className={n.level === 'critical' ? 'dc-risk' : ''}>{level[n.level]}</b>
        <span>{n.message}</span><span className="dc-stats">{new Date(n.at).toLocaleString()} · {n.sent_at ? t('已发送', 'Sent') :
          n.error ? t('发送失败', 'Delivery failed') : lark ? t('待发送', 'Pending') : t('本地记录', 'Local')}</span>
      </div>)}
    </section>
  </>;
}

function Trial({ data, act, t }) {
  const b = data.batch;
  const paused = b?.status === 'paused';
  const unit = g => g === 'growth' ? t('每位有效新用户', 'Per new activated user') : t('每千次目标市场播放', 'Per 1,000 target views');
  const states = { open: t('可以登记', 'Open'), waiting: t('等待结算', 'Waiting'), complete: t('已结束', 'Closed'), paused: t('已止损暂停', 'Paused') };
  function open(e) {
    e.preventDefault();
    const f = new FormData(e.target);
    act({ action: 'open', cap: cents(f.get('cap')), limit_cost: cents(f.get('limit')), resume: b?.id, note: f.get('note') });
  }
  return <section className="card">
    <h3 className="section-title">{t('P3 试投预算', 'P3 pilot budget')}</h3>
    <p className="section-hint">{t('签约即占用预算。首笔结算后自动封批，整批结清才可开下一批。', 'Unpaid commitments count. The first settlement seals the batch. Settle all placements before the next batch.')}</p>
    {data.funnel && <p>{t('本市场累计抽样博主', 'Sample cohort')} · {[
      ['sampled', t('抽中','Sampled')], ['approved', t('通过','Approved')], ['contacted', t('发信','Sent')],
      ['replied', t('回复','Replied')], ['committed', t('签约','Signed')], ['settled', t('结算','Settled')],
    ].map(([k, label]) => label + ' ' + data.funnel[k]).join(' · ')}</p>}
    {b && <>
      <div className="dc-line">
        <b className={paused ? 'dc-risk' : ''}>{states[b.status]}</b>
        <span>{t('已承诺', 'Committed')} {money(b.committed)} / {money(b.cap)}</span>
        <span>{t('余额', 'Remaining')} {money(b.remaining)}</span>
        <span>{t('已结', 'Settled')} {b.settled}/{b.n}</span>
        {b.status === 'open' && <button className={secondary} onClick={() => act({ action: 'seal', id: b.id })}>{t('结束本批登记', 'Seal batch')}</button>}
      </div>
      <progress max={b.cap} value={b.committed} aria-label={t('预算使用', 'Budget used')} />
      <p>{unit(b.goal)} · {money(b.unit_cost)} / {t('上限', 'Limit')} {money(b.limit_cost)} · {t('实际费用', 'Cost')} {money(b.spent)}</p>
      {paused && <p className="dc-risk">{t('零转化、超成本线或超预算。复查后填写重启理由。', 'No results or cost limit exceeded. Document a review before reopening.')}</p>}
    </>}
    {(!b || paused || b.status === 'complete') && <form onSubmit={open} className="dc-line">
      <label>{t('批次总额', 'Batch cap')} ¥<input className="form-input" name="cap" type="number" min="0.01" step="0.01" required /></label>
      <label>{unit(data.goal)} ¥<input className="form-input" name="limit" type="number" min="0.01" step="0.01" required /></label>
      {paused && <input className="form-input" name="note" placeholder={t('重启理由', 'Restart reason')} required />}
      <button className={primary}>{t('批准新批次', 'Authorize batch')}</button>
    </form>}
  </section>;
}

function SpikeChecks({ checks, t, date }) {
  if (!checks?.length) return null;
  return <div className="dc-check">
    {checks.map(x => <div key={x.number}>
      <div className="dc-line">
        <strong className="dc-risk">{x.high ? t('高度可疑', 'Highly unusual') : t('互动偏低', 'Low engagement')}</strong>
        {date && <span>{date.slice(0, 10)}</span>}
        <a href={'https://www.youtube.com/watch?v=' + encodeURIComponent(x.id)} target="_blank" rel="noreferrer">
          {t('视频', 'Video')} {x.number} ↗
        </a>
        <span>{t('播放量为其余视频中位数的', 'Views vs. other videos')} {(x.views / x.baseline.views).toFixed(1)}×</span>
      </div>
      <div className="dc-line dc-stats">
        <span>{t('本条 / 其余视频中位数', 'This video / median of others')} (n={x.peers})</span>
        <span>{t('播放', 'Views')} {x.views.toLocaleString()} / {x.baseline.views.toLocaleString()}</span>
        <span>{t('点赞率', 'Like rate')} {percent(x.likes)} / {percent(x.baseline.likes)}</span>
        <span>{t('评论率', 'Comment rate')} {percent(x.comments)} / {percent(x.baseline.comments)}</span>
      </div>
    </div>)}
    <span className="section-hint">{t('仅依据已有视频数据快查，异常不能证明刷量。', 'Quick check using saved video data. Unusual engagement alone cannot establish fraud.')}</span>
  </div>;
}

function Creator({ c, data, t, act }) {
  const [note, setNote] = useState('');
  const [clear, setClear] = useState(false);
  const agreement = data.blind?.cases.find(r=>r.channel_id===c.id && r.state==='agreed' && !r.placement_id);
  const waiting = c.strategy?.arm==='blind' && !agreement;
  const [price, setQuote] = useState('');
  const quote = agreement ? String(agreement.agreed/100) : price;
  const [forecast,setForecast] = useState({reward:'',users:'',unit:''});
  const insured = !!data.policy?.loss;
  const estimated = cents(quote) + (insured ? cents(forecast.reward) : 0);
  const v = c.videos;
  const g = c.guidance;
  const p3 = c.strategy?.arm === 'failure' || c.tier === 'P3' || !!agreement;
  const b = data.batch;
  const withinCap = !data.policy?.rule || data.policy.rule.remaining >= estimated;
  const withinReserve = !c.reserve || estimated <= c.reserve.remaining;
  const withinTrack = !c.strategy || estimated <= c.strategy.remaining;
  const withinQuality=c.quality?.cap==null || estimated<=c.quality.cap;
  const canCommit = withinQuality && withinCap && withinTrack && withinReserve && (!p3 || (b?.goal === data.goal && b?.status === 'open' && b.remaining >= estimated));
  const gamblingOnly = c.gambling && !c.otherRisk;
  const review = decision => act({ action: 'review', id: c.id, fingerprint: c.fingerprint, note, decision,
    ...(gamblingOnly ? {gambling_reviewed: clear} : {false_positive: clear}) });
  const reasons = {
    reply_decline: t('拒绝回信，请在外联页复盘','Declined reply. Review in Outreach'),
    loss_cap: t('亏损额度不足或已暂停','Loss budget exhausted or paused'), blind: t('独立谈判中','Blinded negotiation'),
    track_budget: t('赛道预算已用完','Track budget exhausted'), pilot_budget: t('等待 P3 批次','Awaiting P3 batch'),
    sample: t('抽样复核', 'Blind sample'), brand_safety: t('品牌安全', 'Brand safety'), anomaly: t('互动异常', 'Unusual engagement'),
    reserve: t('暂拒合作', 'On reserve'), reserve_budget: t('等待可用的 P3 试投预算', 'Awaiting P3 pilot budget'),
    advanced_review: t('晋升后资料有变，需重新复核', 'Evidence changed since approval'),
    promotion_warning: t('推广视频互动异常', 'Unusual promotion metrics'),
    cost_hold: t('成本风控暂停', 'Cost hold'), monthly_cap: t('本月预算已用完', 'Monthly cap reached'),
    reconciliation:t('付款差额待核对','Payment under review'),
    creator_cost: t('跨赛道获客成本超线', 'Activation cost above limit'),
    adjacent_review: t('跨赛道', 'Adjacent'), rejected: t('已拒绝', 'Rejected'), paused: t('试投暂停', 'Pilot paused'),
  };
  return <article className="dc-creator">
    <QualityAdvice quality={c.quality} t={t}/>
    <div className="dc-line">
      <b>{c.name}</b>
      {c.youtube_id && <a href={'https://www.youtube.com/channel/' + encodeURIComponent(c.youtube_id)} target="_blank" rel="noreferrer">YouTube ↗</a>}
      {c.block ? <strong className="dc-risk">{reasons[c.block]}</strong> : <>
        <span>{c.tier} · {t('目标分', 'Goal score')} {c.score ?? '—'}</span>
        <span>{c.contact || (c.reachable ? t('有邮箱', 'Email available') : t('缺邮箱', 'No email'))}</span>
      </>}
    </div>
    {c.strategy && <p className="dc-stats">{trackName(c.strategy.track,t)} · {trackName(c.strategy.bucket,t)}
      {c.strategy.pilot && t(' · 小额试投',' · Capped pilot')} · {t('赛道或试投可用','Track or pilot available')} {money(c.strategy.remaining)}</p>}
    {c.reserve && <div className="dc-check">
      <strong>{c.reserve.phase === 'held' ? t('异常流量暂拒 · 等待同市场连续两次搜索低产出', 'Held for unusual traffic · Waiting for two low-yield searches')
        : c.reserve.phase === 'checking' ? t('正在等待五条合格的新视频数据', 'Waiting for five qualifying videos')
        : t('仅限 P3 小额试投', 'P3 pilot only')}</strong>
      <div className="dc-stats">{t('暂拒日期', 'Held since')} {c.reserve.held_at.slice(0, 10)}
        {c.reserve.checked_at && <> · {t('最近复查', 'Last check')} {c.reserve.checked_at.slice(0, 10)}</>}
        {c.reserve.phase === 'trial' && <> · {t('单人上限为本批总预算的 10%，当前可用', '10% cap per creator. Available now')} {money(c.reserve.remaining)}</>}
      </div>
      <details><summary>{t('原始异常记录', 'Original anomaly')}</summary>
        <SpikeChecks checks={c.reserve.evidence} t={t} />
      </details>
    </div>}
    {c.advancement && <details>
      <summary>{t('P3 晋升 P1 · 三次结算均达标', 'P3 to P1 · Three qualifying settlements')}</summary>
      <p>{t('原评分和历史签约档位保留。每百元产出与当期其他 P3 比较。', 'Original scores and signed tiers are preserved. Results per ¥100 compared with other P3 creators at settlement.')}</p>
      {c.advancement.checks.map(x => <p key={x.id} className="dc-stats">
        {x.at.slice(0, 10)} · {x.per100.toFixed(2)} &gt; {t('中位数', 'Median')} {x.median.toFixed(2)}
        {' · '}{x.peers} {t('位同行', 'peers')} · {t('成本上限', 'Cost limit')} {money(x.limit)}
      </p>)}
    </details>}
    {c.llm_score != null && c.rule_score != null && <p className="dc-stats">
      {t('规则原分', 'Rule')} {c.rule_score} · {t('模型原分', 'Model')} {c.llm_score} · {t('匹配度', 'Fit')} {c.fit}
      {' · '}{t('规则权重', 'Rule weight')} {c.rule_weight}%
    </p>}
    <p>{c.titles?.slice(0, 3).join(' · ')}</p>
    <div className="dc-line dc-stats">
      <span>{t('可比视频', 'Comparable videos')} {v?.sample?.length ?? 0}/5</span>
      <span>{t('播放中位数', 'Median views')} {v?.views?.toLocaleString() ?? '—'}</span>
      <span>{t('点赞率', 'Like rate')} {percent(v?.likes)}</span>
      <span>{t('评论率', 'Comment rate')} {percent(v?.comments)}</span>
      {c.features && <span>{t('匹配 / 表现 / 可信', 'Fit / Performance / Confidence')} {c.features.join(' / ')}</span>}
    </div>
    {!v && c.youtube_id && !['sample', ...holds].includes(c.block) &&
      <button className={secondary} onClick={() => act({ action: 'refresh', id: c.id, fingerprint: c.fingerprint })}>
        {t('获取近期视频（消耗 YouTube 配额，可能需要重新复核）', 'Fetch recent videos (uses quota, may reset approval)')}
      </button>}
    {!c.reserve && <SpikeChecks checks={v?.checks} t={t} />}
    {!v?.checks?.length && v?.alerts?.length > 0 && <p className="dc-risk">{t('播放与互动不一致，请核实流量来源。该信号无法证明刷量。', 'Views and engagement diverge. Check traffic sources before judging authenticity.')}</p>}
    {v?.sample?.length > 0 && <details><summary>{t('逐条视频数据', 'Video statistics')}</summary>
      {v.sample.map(item => <div className="dc-line" key={item.id}>
        <a href={'https://www.youtube.com/watch?v=' + encodeURIComponent(item.id)} target="_blank" rel="noreferrer">{item.published?.slice(0, 10)} ↗</a>
        <span>{t('播放', 'Views')} {item.views ?? '—'}</span><span>♥ {item.likes ?? '—'}</span><span>{t('评论', 'Comments')} {item.comments ?? '—'}</span>
      </div>)}
    </details>}
    {c.block && !holds.includes(c.block) && <div>
      <p>{c.risks?.join(' · ')}</p>
      {c.gambling && <p className="dc-risk">{t('疑似博彩推广，请查看频道内容后决定是否合作。','Possible gambling promotion. Review the channel before deciding.')} · {c.id}</p>}
      {c.risk && <label><input type="checkbox" checked={clear} onChange={e => setClear(e.target.checked)} /> {gamblingOnly
        ? t('已复核博彩相关内容，允许继续评估合作', 'Reviewed gambling content and accept further evaluation')
        : c.gambling ? t('已复核博彩内容，并核实其他风险均为误报','Reviewed gambling content and verified other risks are false positives')
        : t('已核实品牌风险为误报', 'Verified a false positive')}</label>}
      <div className="dc-line">
        <input className="form-input dc-note" placeholder={t('写下复核依据', 'Review rationale')} value={note} onChange={e => setNote(e.target.value)} />
        <button className={primary} disabled={!note.trim() || (c.risk && !clear)} onClick={() => review('approve')}>
          {c.risk && p3 ? t('转入抽样池', 'Return to pool') : t('允许联系', 'Allow outreach')}
        </button>
        <button className={danger} disabled={!note.trim()} onClick={() => review('reject')}>{t('拒绝合作', 'Reject')}</button>
      </div>
    </div>}
    {!c.block && c.decision === 'approve' && <details>
      <summary>{t('撤销联系许可', 'Revoke approval')}</summary>
      <div className="dc-line">
        <input className="form-input dc-note" value={note} onChange={e => setNote(e.target.value)} placeholder={t('写下原因', 'Reason')} />
        <button className={danger} disabled={!note.trim()} onClick={() => review('reject')}>{t('拒绝并撤下待发邮件', 'Reject and cancel scheduled email')}</button>
      </div>
    </details>}
    {!c.block && waiting && <p className="dc-stats">{t('仅在人工谈妥后可登记。请在独立议价页查看进度。','Agreement required. See the negotiation study for progress.')}</p>}
    {!c.block && !waiting && g && <details><summary>{t('谈判参考与合作登记', 'Negotiation and commitment')}</summary>
      <p>{t('同市场同档历史', 'Market and tier history')} · {g.n} {t('单', 'deals')} · {t('费用中位数', 'Median fee')} {money(g.median)}
        {' · '}{t('中间 50% 区间', 'Middle 50%')} {g.range?.map(money).join(' – ') ?? t('样本不足', 'Insufficient data')} · CPA {money(g.cpa)}</p>
      <p>{t('该博主已结算', 'Prior deals')} {g.prior} · CPA {money(g.previous_cpa)} · {t('有效新用户中位数', 'Median activated users')} {g.usual_users ?? '—'}</p>
      <form onSubmit={e => { e.preventDefault(); act({ action: 'commit', id: c.id, version: c.version, advanced_at: c.advancement?.at, batch_id: b?.id, fingerprint: c.fingerprint, quote: cents(quote), ...(insured ? forecastFields(forecast) : {}), contact_source: agreement ? 'manual' : new FormData(e.target).get('source'), confirmed: true }); }}>
        <div className="dc-line">
          <label>{t('首次有效联系', 'First successful contact')} <select className="form-input" name="source" disabled={!!agreement} defaultValue={agreement?"manual":"unknown"}>
            <option value="unknown">{t('待核实', 'Unverified')}</option>
            <option value="agent">Agent</option>
            <option value="manual">{t('人工', 'Manual')}</option>
          </select></label>
          <label>{insured ? t('谈妥预付费','Agreed prepayment') : t('谈定费用', 'Agreed cost')} ¥ <input className="form-input" type="number" required min="0.01" step="0.01" readOnly={!!agreement} value={quote} onChange={e => setQuote(e.target.value)} /></label>
          {quote && g.usual_users > 0 && <span>{t('按历史用户量估算 CPA', 'CPA at past volume')} {money(estimated / g.usual_users)}</span>}
          {quote && data.goal === 'reach' && v?.views > 0 && <span>{t('按普通播放估算千次成本', 'Cost per 1k ordinary views')} {money(estimated * 1000 / v.views)}</span>}
        </div>
        {insured && <Forecast market={data.market} goal={data.goal} id={c.id} quote={quote} values={forecast} setValues={setForecast} t={t}/>}
        {g.range && estimated > g.range[1] && <p className="dc-risk">{t('高于历史四分位区间，建议核对交付范围，协商置顶或二次展示。', 'Above the historical range. Check scope and discuss a pinned link or second placement.')}</p>}
        {!withinReserve && <p className="dc-risk">{t('超过该博主本批次的试投限额。', 'Over this creator’s pilot limit for the batch.')}</p>}
        {!withinTrack && <p className="dc-risk">{t('超过赛道或单人试投余额','Exceeds track or pilot balance')}</p>}
          {withinTrack && withinReserve && !canCommit && <p className="dc-risk">{!withinQuality ? t('超过用户质量复投上限。','Over the user-quality repeat-placement limit.') :
            !withinCap ? t('超出该市场当前目标的月预算。', 'Over the monthly market budget.') : t('缺少当前目标的 P3 批次或可用预算不足。', 'Open a matching P3 batch or check the remaining limit.')}</p>}
        <div className="dc-line">
          <label><input type="checkbox" required /> {t('我已确认价格和交付，登记费用承诺', 'I confirm the terms and commitment')}</label>
          <button className={primary} disabled={!canCommit}>{t('登记合作', 'Record commitment')}</button>
        </div>
      </form>
    </details>}
  </article>;
}

export default function DecisionsPage() {
  const { lang } = useI18n();
  const t = (zh, en) => lang === 'zh' ? zh : en;
  const [market, setMarket] = useState('PK');
  const [data, setData] = useState(null);
  const [tab, setTab] = useState('rank');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [size, setSize] = useState(1);
  const [limit, setLimit] = useState(10);
  useEffect(() => {
    let current = true;
    setData(null);
    setError('');
    api.decisions(market).then(r => { if (current) setData(r); }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [market]);
  async function act(body) {
    setBusy(true);
    setError('');
    try {
      if (body.action === 'refresh') {
        const result = await api.refreshCreator(market, body);
        if (!result.ok) setError(t('没有获取到视频数据，保留原记录。', 'No video data. Previous record kept.'));
      } else if (body.action === 'user_quality') await api.saveUserQuality(market,body.items);
      else if (body.action === 'video') await api.trackVideo(market, body);
      else await api.decide(market, { goal: data.goal, ...body });
      const next = await api.decisions(market);
      setData(next);
      if (body.action === 'sample' || body.action === 'track_sample') { setTab('review'); setQuery(''); setSize(1); }
      if (body.action === 'commit' || body.action === 'allocate_blind') setTab('deals');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  const list = data?.creators || [];
  const groups = {
    rank: list.filter(c => !c.block),
    review: list.filter(c => c.block && !holds.includes(c.block)),
    held: list.filter(c => holds.includes(c.block)),
    reserve: list.filter(c => c.reserve),
  };
  const shown = groups[tab]?.filter(c => [c.name,c.id,c.youtube_id].some(value=>value?.toLowerCase().includes(query.trim().toLowerCase())));
  const tabs = {
    rank: t('候选排序', 'Ranking'), review: t('待复核', 'Review'), held: t('已拦截', 'Held'),
    blind: t('独立议价','Blind study'), tracks: t('赛道策略','Tracks'), reserve: t('暂拒与试投', 'Reserve & pilots'), potential: t('潜力博主', 'Growth watch'), controls: t('成本风控', 'Cost controls'),
    deals: t('预算与结算', 'Budget & results'), weights: t('权重学习', 'Learning'),
  };
  return <div className="page-container decisions">
    <div className="page-header dc-line">
      <div><h2>{t('合作决策', 'Decisions')}</h2>
        <p>{t('按市场选择目标。评分辅助选人，报价、签约与付款由人决定。', 'Choose a goal by market. People negotiate, sign and pay.')}</p>
      </div>
      <select className="form-input" aria-label={t('市场', 'Market')} value={market} disabled={busy} onChange={e => { setMarket(e.target.value); setQuery(''); setSize(1); }}>
        <option value="PK">{t('巴基斯坦', 'Pakistan')}</option><option value="IN">{t('印度', 'India')}</option><option value="BD">{t('孟加拉国', 'Bangladesh')}</option>
      </select>
    </div>
    {error && <div className="dc-risk" role="alert">{error} <button className={secondary} onClick={() => window.location.reload()}>{t('刷新', 'Refresh')}</button></div>}
    {data?.user_quality?.product.suspected && <p className="dc-risk">{t('多个档位的留存和复任务率同时下降，请优先检查产品体验、奖励与任务供给。','Retention and repeat-task rates declined across multiple tiers. Review product experience, rewards and task availability.')}</p>}
    {!data && !error && <p>{t('加载中…', 'Loading…')}</p>}
    {data && <fieldset key={market} disabled={busy}>
      <div className="card dc-line dc-controls">
        <div>
          <h3 className="section-title">{t('投放目标', 'Campaign goal')}</h3>
          <p className="section-hint">{data.goal === 'growth' ? t('降低首次完成任务的新用户成本', 'Lower activation cost') : t('降低目标市场的千次有效播放成本', 'Lower cost per 1,000 target views')}</p>
        </div>
        <div className="dc-line">{['growth','reach'].map(g => <button key={g} className={data.goal === g ? primary : secondary} aria-pressed={data.goal === g} onClick={() => g !== data.goal && act({ action: 'goal', next: g })}>
          {g === 'growth' ? t('拉新', 'Growth') : t('曝光', 'Reach')}</button>)}</div>
        <div className="dc-line"><span>{t('P3 可抽样', 'P3 pool')} <b>{data.pool}</b></span>
          <input aria-label={t('抽样数量', 'Sample size')} type="number" min="1" max={Math.min(20,data.pool)} className="form-input" value={size} onChange={e => setSize(Number(e.target.value))} />
          <button className={secondary} disabled={!Number.isInteger(size) || size < 1 || size > Math.min(20,data.pool)} onClick={() => act({ action: 'sample', size })}>{t('随机抽样', 'Sample')}</button>
        </div>
      </div>
      <div className="dc-tabs">{Object.entries(tabs).map(([id, label]) => <button key={id} aria-pressed={id === tab} onClick={() => { setTab(id); setLimit(10); setQuery(''); }}>
        {label}{groups[id] ? ' · ' + groups[id].length : ''}</button>)}</div>
      {shown && <section className="card">
        <div className="dc-line dc-controls">
          <p className="section-hint">{tab === 'reserve' ? t('两次完整搜索都难以找到新人后，Agent 会自动复查最新五条视频。通过后只允许在 P3 批次内小额试投。', 'After two low-yield searches the agent checks the latest five uploads. Passing only allows a capped P3 pilot.')
            : tab === 'review' ? t('抽样时隐藏原评分。复核通过只解除联系限制，不会立即发信。', 'Scores are hidden for samples. Approval only releases the outreach hold.') :
            t('目标分只用于推荐。缺少可比数据时保留原档位，普通播放仅作参考。', 'Advisory scores preserve the original tiers. Public views are a proxy.')}
            {' · '}{t('排队或资料不全', 'Queued or incomplete')} {data.incomplete}</p>
          <input className="form-input" placeholder={t('查找博主', 'Find creator')} value={query} onChange={e => setQuery(e.target.value)} />
        </div>
        {shown.slice(0,limit).map(c => <Creator key={c.id + data.goal + c.fingerprint} c={c} data={data} t={t} act={act} />)}
        {!shown.length && <p>{t('暂无匹配的博主', 'No matching creators')}</p>}
        {shown.length > limit && <button className={secondary} onClick={() => setLimit(limit + 10)}>{t('加载更多', 'Load more')}</button>}
      </section>}
      {tab === 'potential' && <GrowthWatch rows={data.growth || []} t={t} query={query} setQuery={setQuery} limit={limit} setLimit={setLimit} />}
      {tab === 'deals' && <>
        <Trial data={data} act={act} t={t} />
        <section className="card"><h3 className="section-title">{t('合作记录', 'Placements')} · {data.placements.length}</h3>
          <p className="section-hint">{t('新合作观察期（周）', 'Observation period in weeks')} · {data.weeks} · {t('有匹配的已导入合作时请关联，避免重复统计。', 'Link matching imports to avoid counting a deal twice.')}</p>
          {data.placements.map(p => <Placement key={p.id} p={p} act={act} t={t} />)}
        </section>
      </>}
      {tab === 'blind' && data.blind && <BlindAdmin key={market+data.goal} data={data} act={act} t={t}/>}
      {tab === 'tracks' && data.strategy && <TrackPanel key={market+data.goal+(data.strategy.plan?.revision || '')} data={data} act={act} t={t}/>}
      {tab === 'controls' && data.policy && <Controls key={market + data.goal} data={data} act={act} t={t} />}
      {tab === 'weights' && <section className="card">
        <h3 className="section-title">{t('匹配度 / 内容表现 / 数据可信度', 'Fit / Performance / Confidence')}</h3>
        <p>{t('每档至少 20 位不同博主的完整结算样本。只用早期结果调参，后期样本中排名前半的每百元产出提升超过 5% 才建议调整。历史回测仍有选择偏差。', 'At least 20 distinct settled creators per tier. Tune on earlier outcomes. Propose only above 5% improvement in top-half results per ¥100 on later data. Selection bias remains.')}</p>
        <p className="section-hint">{t('配置成本规则后，达标的权重在结算时自动更新。20% 的候选继续用旧权重作对照。', 'With cost controls, qualifying weights update at settlement. A 20% control group keeps the old weights.')}</p>
        <p className="section-hint">{t('匹配度按同市场、目标和档位的结算表现学习。规则原分先按历史分布换算。样本不足时沿用现有权重，P3 复核和预算限制保持不变。', 'Fit learns from paired scores in the same market, goal and tier. Rule scores are scaled using historical data. Limited evidence keeps the existing mix. P3 checks and budgets still apply.')}</p>
        {data.goal === 'growth' && <p className="section-hint">{t(
          '拉新优先选择同等预算下完成首次任务人数更多的组合。月预算和获客成本上限仍然生效，ROI 仅供参考。',
          'Growth prioritizes more first-task completions at equal spend. Monthly budget and CPA limits apply. ROI is informational.'
        )}</p>}
        {data.p3_learning && <AdvancementReport info={data.p3_learning} t={t} />}
        {data.weights.map(w => <div className="dc-creator" key={w.tier}><div className="dc-line">
          <b>{w.tier}</b><span>{w.weights.join('% / ')}%</span>
          <span>{t('可用样本', 'Eligible')} {w.n} · {t('版本', 'Version')} {w.version}</span>
          {!!w.version && <button className={secondary} onClick={() => act({ action: 'rollback', tier: w.tier, version: w.version })}>{t('回滚', 'Rollback')}</button>}
        </div>
        {w.sources && <>
          <p>{t('匹配度构成', 'Fit mix')} · {t('规则', 'Rule')} {w.mix.rule}% / {t('大模型', 'Model')} {100 - w.mix.rule}%
            {' · '}{t('双评分样本', 'Paired creators')} {w.sources.n} · {w.sources.weeks} {t('周', 'weeks')}</p>
          {w.lastMix && <p>{t('本版上线时的验证结果', 'Validation at release')} · n={w.lastMix.test} · {t('每百元产出', 'Results per ¥100')} {w.lastMix.before.per100.toFixed(2)} → {w.lastMix.after.per100.toFixed(2)}
            {' · '}ROI {percent(w.lastMix.before.roi)} → {percent(w.lastMix.after.roi)}</p>}
          {w.sources.after && <p>{t('候选规则权重', 'Candidate rule weight')} {w.sources.candidate}% · {t('验证集每百元产出', 'Holdout results per ¥100')} {w.sources.before.per100.toFixed(2)} → {w.sources.after.per100.toFixed(2)}
            {w.sources.after.roi == null
              ? t(' · 收益数据不全，本次只比较成本效率', ' · Incomplete revenue data. Comparing cost efficiency only.')
              : <> · ROI {percent(w.sources.before.roi)} → {percent(w.sources.after.roi)}</>}
            {w.sources.roi_blocked && <strong className="dc-risk"> · {t('收益未达标，保留当前组合', 'ROI check failed. Current mix retained.')}</strong>}</p>}
        </>}
        {w.after != null && <p>{t('后期验证每百元产出', 'Later outcomes per ¥100')} {w.before.toFixed(2)} → {w.after.toFixed(2)} · n={w.test}</p>}
        {w.shadow && <p>{t('备选权重，仅回测', 'Alternative for evaluation only')} {w.shadow.join(' / ')}</p>}
        {w.proposal && !data.policy?.rule && <button className={primary} onClick={() => act({ action: 'approve_weights', tier: w.tier, version: w.version, weights: w.proposal })}>{t('批准权重', 'Approve')} {w.proposal.join(' / ')}</button>}
        </div>)}
      </section>}
    </fieldset>}
  </div>;
}

function Observation({ row, t }) {
  if (!row.at) return <span>{t('等待首次周检', 'Awaiting first check')}</span>;
  const display = n => n == null ? '—' : n.toLocaleString();
  return <>
    <div className="dc-line dc-stats">
      <span>{row.at.slice(0, 10)}</span>
      <span>{t('播放中位数', 'Median views')} {display(row.median_views)} · {percent(row.view_growth)}</span>
      <span>{t('互动率中位数', 'Median engagement')} {percent(row.engagement)}</span>
      <span>{t('订阅', 'Subscribers')} {display(row.subscribers)} · {percent(row.subscriber_growth)}</span>
      {row.potential && <strong>{t('播放增长', 'Views rising')}</strong>}
      {!row.checks?.length && !row.prior_checks?.length && (!!row.alerts?.length || row.prior_alert) && <strong className="dc-risk">{t('互动异常，需核查', 'Check unusual engagement')}</strong>}
      {row.view_growth > 0 && row.engagement == null && !row.potential && <span>{t('互动数据不足', 'Incomplete engagement data')}</span>}
      {row.status === 'failed' && <span>{t('读取失败，稍后重试', 'Read failed. Retry pending.')}</span>}
      {row.status === 'unavailable' && <span>{t('频道不可用', 'Channel unavailable')}</span>}
    </div>
    <SpikeChecks checks={row.checks} t={t} />
    <SpikeChecks checks={row.prior_checks} date={row.previous_at} t={t} />
    {row.videos?.length > 0 && <details>
      <summary>{t('最近视频播放量', 'Recent video views')} · {row.videos.length}/5</summary>
      {row.videos.map(v => <div className="dc-line" key={v.id}>
        <a href={'https://www.youtube.com/watch?v=' + encodeURIComponent(v.id)} target="_blank" rel="noreferrer">{v.published.slice(0, 10)} · {v.id}</a>
        <span>{t('播放', 'Views')} {display(v.views)} · {t('点赞', 'Likes')} {display(v.likes)} · {t('评论', 'Comments')} {display(v.comments)}</span>
      </div>)}
    </details>}
  </>;
}

function GrowthWatch({ rows, t, query, setQuery, limit, setLimit }) {
  const filtered = rows.filter(r => r.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <section className="card">
    <div className="dc-line">
      <h3 className="section-title">{t('每周增长观察', 'Weekly growth')} · {rows.filter(r => r.potential).length}/{rows.length} {t('优先观察', 'to watch')}</h3>
      <input className="form-input" placeholder={t('查找博主', 'Find creator')} value={query} onChange={e => setQuery(e.target.value)} />
    </div>
    <p className="section-hint">{t('优先展示近五条视频播放中位数上升、互动数据完整且未发现异常的博主。按播放增幅排序，同增幅比较播放量和互动率。订阅量仅供参考。普通视频播放不计入 App 推广曝光。', 'Prioritize rising median views across five uploads with complete engagement and no detected anomalies. Break growth ties by views and engagement. Subscriber counts are informational. Ordinary views do not count as app campaign exposure.')}</p>
    {filtered.slice(0, limit).map(r => <article className="dc-creator" key={r.id}>
      <b>{r.name}</b><Observation row={r} t={t} />
    </article>)}
    {filtered.length > limit && <button className={secondary} onClick={() => setLimit(limit + 10)}>{t('加载更多', 'Load more')}</button>}
  </section>;
}

function AdvancementReport({ info, t }) {
  const labels = {
    views: t('播放量', 'Views'), like_rate: t('点赞率', 'Like rate'), comment_rate: t('评论率', 'Comment rate'),
    confidence: t('数据可信度', 'Confidence'),
    keyword: t('首次发现词', 'Discovery keyword'),
    view_growth: t('播放周增幅', 'View growth'),
  };
  return <div className="dc-creator">
    <strong>{t('P3 晋升 P1', 'P3 to P1')} · {info.promoted}</strong>
    <p>{t('连续三次成熟结算均符合成本上限，且每次每百元产出都高于同期 P3 中位数。', 'Three consecutive mature results must each meet the cost limit and beat the peer median per ¥100.')}</p>
    <p className="section-hint">{t('按首次签约资料比较晋升组和其他复购 P3。每组至少', 'Compare first-signing traits of promoted and other repeat P3 creators. Minimum per group')}
      {' '}{info.minimum} · {info.weeks} {t('周', 'weeks')}</p>
    {!info.traits.length && <p>{t('尚无足够证据提取共同特征。', 'Insufficient evidence for common traits.')}</p>}
    {info.traits.map(x => <p key={x.metric}>
      {labels[x.metric]} · {x.keyword || (x.direction === 'above' ? t('高于对照组中位数', 'Above peer median') : t('低于对照组中位数', 'Below peer median'))}
      {' · '}{t('晋升组', 'Promoted')} {x.matches}/{x.n} · {t('对照组', 'Peers')} {x.peer_matches}/{x.peer_n}
    </p>)}
  </div>;
}

function Weekly({ p, t, act }) {
  const f = p.feedback;
  const last = f?.periods?.at(-1);
  const history = f?.history;
  return <>
    {!p.settled_at && Date.parse(p.due_at) > Date.now() && !f?.periods?.some(w => w.users != null) && <details>
      <summary>{t('推广视频跟踪', 'Track promotion')}{p.promotion?.alert && <b className="dc-risk"> · {t('互动异常，等待转化数据', 'Unusual engagement, awaiting results')}</b>}</summary>
      <p>{t('关联后查询 YouTube，使用 API 配额。收到首份转化数据或到期前，每天更新一次。', 'Uses YouTube quota to check daily until initial results arrive or the observation period ends.')}</p>
      <form className="dc-line" onSubmit={e => {
        e.preventDefault();
        act({ action: 'video', id: p.id, video: new FormData(e.target).get('video') });
      }}>
        <input className="form-input" name="video" defaultValue={p.promotion?.id} placeholder="YouTube Video ID" required minLength={11} maxLength={11} />
        <button className={secondary}>{t('关联并检查', 'Link & check')}</button>
      </form>
      {p.promotion && <p>{t('播放 / 点赞 / 评论', 'Views / Likes / Comments')} · {[p.promotion.views,p.promotion.likes,p.promotion.comments].map(v => v ?? '—').join(' / ')} · {new Date(p.promotion.at).toLocaleString()}</p>}
    </details>}
    {!p.settled_at && !!p.choices?.length && <form className="dc-line" onSubmit={e => {
      e.preventDefault();
      act({ action: 'link_deal', id: p.id, deal_id: new FormData(e.target).get('source') });
    }}>
      <select className="form-input" required name="source" defaultValue="">
        <option value="">{t('选择同期合作记录', 'Select a matching deal')}</option>
        {p.choices.map(d => <option key={d.id} value={d.id}>{d.deal_date} · {d.id.slice(0, 8)}</option>)}
      </select>
      <button className={secondary}>{t('关联周报', 'Link weekly results')}</button>
    </form>}
    {!p.settled_at && !last && <p>{p.deal_id ? t('等待周报数据', 'Waiting for weekly results') : t('可在合作台账登记同一博主，再关联周报。', 'Record this creator in Deals to link weekly results.')}</p>}
    {f?.stale && <p className="dc-risk">{t('周报缺失或数据异常，请核对来源。保留上次记录。', 'Weekly source missing or inconsistent. Last records retained.')}</p>}
    {last && <details open={!p.settled_at}>
      <summary>{t('累计周报', 'Cumulative results')} · {f.paused ? t('暂缓新增合作', 'New deals on hold') : last.recovered ? t('成本下降超过 25%，恢复候选资格', 'Cost fell over 25%, eligible again') : t('持续观察', 'Tracking')}</summary>
      {f.periods.map(w => <p className="dc-stats" key={w.week}>
        W{w.week} · {w.date} · {money(w.cost)} · {w.users ?? '—'} {t('有效用户', 'activations')} {w.new_users!=null && <>（{t('本期新增','new this period')} {w.new_users}）</>} · CPA {money(w.cpa)}
        {history?.curve[w.week - 1]?.cpa != null && <> · {t('历史同期', 'Historical CPA')} {money(history.curve[w.week - 1].cpa)}</>}
      </p>)}
      {!!history?.n && <p>{t('同类合作', 'Comparable creators')} {history.n} · {t('零转化', 'Zero conversions')} {history.zero} · {t('各期累计转化占比', 'Cumulative shares')} {history.curve.map(row => percent(row.share)).join(' / ')}</p>}
      {f.early && <p>{t('同类博主此时通常还不到最终转化的一半。后续继续跟踪，成本限制仍然有效。', 'Comparable creators have typically delivered under half of final activations at this point. Limits still apply.')}</p>}
    </details>}
  </>;
}

function Placement({ p, act, t }) {
  const [deal, setDeal] = useState('');
  const growth = p.goal === 'growth';
  function submit(e) {
    e.preventDefault();
    const f = new FormData(e.target);
    act({ action: 'settle', id: p.id, confirmed: true, deal_id: deal || null, cost: cents(f.get('cost')),
      attribution_fault: f.get('fault')?.trim() || null,
      contribution: f.get('contribution') === '' ? null : cents(f.get('contribution')),
      users: growth ? Number(f.get('result')) : null, views: growth ? null : Number(f.get('result')) });
  }
  return <article className="dc-creator">
    <div className="dc-line"><b>{p.name}</b>{p.tier} · {growth ? t('拉新', 'Growth') : t('曝光', 'Reach')} · {money(p.quote)}
      <span>{t('首次有效联系', 'First successful contact')} · {p.contact_source === 'agent' ? 'Agent' : p.contact_source === 'manual' ? t('人工', 'Manual') : t('待核实', 'Unverified')}</span>
      {p.settled_at ? <span>{t('已结算', 'Settled')} {money(p.cost)} · {growth ? p.users : p.views}</span>
        : <span>{t('观察截止', 'Matures')} {new Date(p.due_at).toLocaleString()}</span>}
    </div>
    {p.signed_growth && <details><summary>{t('签约时可见的周检数据', 'Weekly data available at signing')}</summary>
      <Observation row={p.signed_growth} t={t} />
    </details>}
    {p.settled_at && p.contribution != null && <p>{t('合作利润', 'Contribution after creator cost')} {money(p.contribution - p.cost)} · ROI {percent((p.contribution - p.cost) / p.cost)}</p>}
    {!!p.recon_hold && <p className="dc-risk">{t('付款差额待核对。周报继续接收，结算、复投和 ROI 学习暂停。','Payment under review. Weekly reporting continues while settlement, repeat placement and ROI learning are paused.')}</p>}
    <PaymentAccount p={p} act={act} t={t}/>
    <Weekly p={p} act={act} t={t} />
    {p.outcome_state && <p>{({
      awaiting:t('待回传或待核对','Awaiting verified data'), weekly_zero:t('周报零新增，继续观察','Weekly zero, continue tracking'),
      weekly:t('已收到周报','Weekly data received'), final_zero:t('最终零新增','Confirmed final zero'),
      reconciliation:t('付款待对账','Payment under review'),final:t('已确认最终新增','Final activations confirmed'), attribution_fault:t('已核实归因故障','Verified attribution fault')
    })[p.outcome_state]} {p.attribution_fault}</p>}
    {growth && p.settled_at && !p.attribution_fault && <details><summary>{t('登记已核实的归因故障','Record a verified attribution fault')}</summary>
      <form onSubmit={e=>{e.preventDefault(); act({action:'attribution_fault',id:p.id,note:new FormData(e.target).get('note')});}}>
        <input className="form-input" name="note" aria-label={t('故障原因','Fault reason')} maxLength={500} required/>
        <button className={secondary}>{t('保存原因','Save reason')}</button>
      </form></details>}
    <QualityObservation p={p} act={act} t={t}/>
    {!p.recon_hold && !p.settled_at && Date.parse(p.due_at) <= Date.now() && <form className="dc-line" onSubmit={submit}>
      <select className="form-input" value={deal} onChange={e => setDeal(e.target.value)}>
        <option value="">{t('手工结算', 'Manual settlement')}</option>
        {p.imports.map(d => <option key={d.id} value={d.id}>{d.deal_date} · {money(d.cost)} · {d.users}</option>)}
      </select>
      {!deal && <label>{t('总费用', 'Total')} ¥<input type="number" className="form-input" name="cost" required min="0.01" step="0.01" /></label>}
      {(!growth || !deal) && <label>{growth ? t('完成首次任务的新增用户', 'Activated users') : t('目标市场有效播放', 'Target views')}
        <input type="number" className="form-input" name="result" required min="0" step="1" /></label>}
      <label>{t('归因收入扣除其他成本，未扣博主费用（选填）', 'Attributed value after other costs, before creator fee (optional)')} ¥
        <input type="number" className="form-input" name="contribution" step="0.01" /></label>
      {growth && <label>{t('已核实的归因故障原因（选填）','Verified attribution fault (optional)')}
        <input className="form-input" name="fault" maxLength={500}/></label>}
      <label><input type="checkbox" required /> {t('已核对归因情况和实际支出', 'Final results confirmed')}</label>
      <button className={primary}>{t('保存结算', 'Settle')}</button>
    </form>}
  </article>;
}
