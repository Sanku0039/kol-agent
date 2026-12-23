import React from 'react';
const money=value=>'¥'+(value/100).toFixed(2);
const rate=value=>value==null?'—':(value*100).toFixed(1)+'%';

export function QualityControls({data,act,t}) {
  const quality=data.user_quality;
  if(!quality)return null;
  const {rule,product}=quality;
  return <section className="card dc-creator">
    <h3>{t('新增用户质量与复投','Acquired user quality and repeat placements')}</h3>
    <p>{t('按同市场、签约档位和相同合作周期比较成熟数据。初期在现有预算内探索。','Compare mature observations within the market, signing tier and observation period. Launch-stage exploration follows existing budgets.')}</p>
    <form className="dc-line" onSubmit={event=>{
      event.preventDefault();
      const form=new FormData(event.currentTarget);
      act({action:'quality_rules',stage:form.get('stage'),minimum:Number(form.get('minimum'))});
    }}>
      <label>{t('产品阶段','Product stage')} <select className="form-input" name="stage" defaultValue={rule.stage}>
        <option value="auto">{t('沿用亏损风控阶段','Use loss-control stage')}</option>
        <option value="launch">{t('初期拉新','Launch')}</option>
        <option value="growth">{t('增长','Growth')}</option><option value="mature">{t('成熟','Mature')}</option>
      </select></label>
      <label>{t('同档最低可比博主数','Minimum comparable creators')} <input className="form-input" name="minimum" type="number" min="5" max="10000" required defaultValue={rule.minimum}/></label>
      <button className="btn btn-primary btn-sm">{t('保存用户质量规则','Save user quality rules')}</button>
    </form>
    {product.comparisons.map(row=><p key={row.tier}>{row.tier} · {row.weeks} {t('周','weeks')} ·
      {t('近期 / 前期七日留存','Recent / previous 7-day retention')} {rate(row.recent.retention)} / {rate(row.previous.retention)}
      {' · '}{t('复任务率','Repeat task rate')} {rate(row.recent.repeat)} / {rate(row.previous.repeat)}</p>)}
  </section>;
}

export function QualityAdvice({quality,t}) {
  if(quality?.mode!=='reduced')return null;
  return <p className="dc-risk">{t('连续合作的留存、复任务率和净贡献均弱于同档基准，已缩减复投额度。','Repeated placements underperformed comparable retention, repeat-task and contribution baselines. Repeat spending is reduced.')}
    {' '}{t('本次费用上限','Current cost ceiling')} {money(quality.cap)} · n={quality.peers}</p>;
}

export function QualityObservation({p,act,t}) {
  if(p.goal!=='growth')return null;
  const latest=p.quality_latest;
  return <details>
    <summary>{t('新增用户质量记录','Acquired user quality')}</summary>
    {latest && <p>{latest.as_of} · {t('七日留存','7-day retention')} {rate(latest.retention)} ({latest.retained7}/{latest.eligible7})
      {' · '}{t('复任务率','Repeat task rate')} {rate(latest.repeat)}
      {' · '}{latest.status==='empty'?t('本单无有效新增，费用计入成本风控','No activated users. Costs remain in cost controls'):
        latest.mature?t('可用于成熟比较','Eligible for mature comparisons'):t('观察中或结算资料待补齐','Provisional or awaiting complete settlement data')}</p>}
    <form className="dc-line" key={latest?.sample_id || 'new'} onSubmit={event=>{
      event.preventDefault();
      const form=new FormData(event.currentTarget);
      act({action:'user_quality',items:[{placement_id:p.id,as_of:form.get('as_of'),source:form.get('source'),
        ...Object.fromEntries(['activated','eligible7','retained7','repeat_users'].map(key=>[key,Number(form.get(key))]))}]});
    }}>
      <label>{t('数据截至日期 UTC','Observation date UTC')} <input className="form-input" name="as_of" type="date" required max={new Date().toISOString().slice(0,10)} defaultValue={latest?.as_of}/></label>
      {Object.entries({
        activated:t('累计首次任务人数','Cumulative activated users'),
        eligible7:t('已满七天可观察人数','Users eligible for 7-day observation'),
        retained7:t('其中第七天仍活跃人数','Eligible users active on day 7'),
        repeat_users:t('合作周期内完成至少两次任务人数','Users completing at least two tasks within the collaboration period')
      }).map(([key,label])=><label key={key}>{label} <input className="form-input" required name={key} type="number" min="0" step="1"
        defaultValue={latest?.[key] ?? (key==='activated'?p.users ?? '':'')}/></label>)}
      <label>{t('数据来源','Source reference')} <input className="form-input" name="source" required maxLength="80" defaultValue="manual"/></label>
      <button className="btn btn-secondary btn-sm">{t('保存质量记录','Save quality observation')}</button>
    </form>
  </details>;
}
