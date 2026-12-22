import React, { useEffect, useState } from 'react';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import './decisions.css';

const money = n => n == null ? '—' : '¥' + (n/100).toFixed(2);
const cents = n => Math.round(Number(n)*100);
const primary = 'btn btn-primary btn-sm';
const secondary = 'btn btn-secondary btn-sm';
const outcomes = {
  excluded:['已排除','Excluded'],ready:['待联系','Ready'],open:['谈判中','In discussion'],agreed:['已谈妥','Agreed'],
  price:['价格未谈拢','Price gap'],silent:['无回复','No reply'],declined:['拒绝合作','Declined'],optout:['拒绝再联系','Do not contact']
};

export function LossControls({data,act,t}) {
  const s=data.policy.loss;
  function save(e) {
    e.preventDefault();
    const f=new FormData(e.currentTarget);
    act({action:'loss_limits',cap:cents(f.get('total')),buffer:cents(f.get('buffer')),minimum:Number(f.get('minimum')),
      stage:f.get('stage'),competition:f.get('competition')});
  }
  return <section className="card dc-creator">
    <h3 className="section-title">{t('亏损预算与风险准备金','Loss budget and contingency')}</h3>
    <p className="section-hint">{t('按市场和目标从启用时累计，包含未结合作，不按月重置。准备金包含在总上限内，只吸收超出预测的损失。','Per market and goal, includes outstanding commitments at activation. No monthly reset. Contingency is inside the ceiling for unexpected losses only.')}</p>
    {s && <>
      <div className="dc-budgets">
        {[[t('已确认亏损','Realized loss'),s.realized],[t('未结预留','Outstanding'),s.pending],
          [t('准备金已用','Contingency used'),s.buffer_used],[t('可新增亏损','Available for new risk'),s.available]].map(([k,v])=>
          <div key={k}><div className="dc-stats">{k}</div><b>{money(v)}</b></div>)}
      </div>
      <progress max={s.cap} value={Math.min(s.cap,s.used)}/>
      <p className="dc-stats">{money(s.used)} / {money(s.cap)} · {t('校准分位','Error percentile')} {Math.round(s.quantile*100)}%</p>
      {s.missing>0 && <p className="dc-risk">{s.missing} {t('笔未填贡献，暂按全额费用计亏。','missing contributions counted at full cost.')}</p>}
      {s.over && <strong className="dc-risk">{t('超出亏损上限，暂停新增投放','Loss ceiling exceeded. New business paused.')}</strong>}
      <details><summary>{t('查看逐笔预留','Inspect individual reserves')}</summary>
        {s.detail.map(r=><p key={r.id}>{data.placements.find(p=>p.id===r.id)?.name} · {t('初始 / 当前','Initial / current')} {money(r.planned)} / {money(r.current)} · {t('第','Week ')}{r.week}{t('周','')} · {t('历史低估','Underestimated')} {r.underestimated}/{r.n} · {r.adjusted?t('动态校准','Calibrated'):t('全额预留','Unadjusted')}</p>)}
      </details>
    </>}
    <form className="dc-line" onSubmit={save}>
      <label>{t('亏损总上限','Loss ceiling')} ¥ <input className="form-input" type="number" name="total" min="0.01" step="0.01" required defaultValue={s?s.cap/100:''}/></label>
      <label>{t('内含准备金','Included contingency')} ¥ <input className="form-input" type="number" name="buffer" min="0" step="0.01" required defaultValue={s?s.buffer/100:''}/></label>
      <label>{t('校准最低人数','Calibration minimum')} <input className="form-input" type="number" name="minimum" min="5" max="10000" required defaultValue={s?.minimum || 20}/></label>
      <label>{t('阶段','Stage')} <select className="form-input" name="stage" defaultValue={s?.stage || 'growth'}>
        <option value="launch">{t('初期','Launch')}</option><option value="growth">{t('增长','Growth')}</option><option value="mature">{t('成熟','Mature')}</option>
      </select></label>
      <label>{t('竞争强度','Competition')} <select className="form-input" name="competition" defaultValue={s?.competition || 'normal'}>
        <option value="low">{t('低','Low')}</option><option value="normal">{t('中','Normal')}</option><option value="high">{t('高','High')}</option>
      </select></label>
      <button className={primary}>{t('保存亏损预算','Save loss budget')}</button>
    </form>
  </section>;
}

export function Forecast({market,goal,id,quote,values,setValues,t}) {
  const [response,setResponse]=useState(null);
  const ready=quote>0 && Object.values(values).every(v=>v!=='' && Number(v)>=0);
  const payload={id,goal,quote:cents(quote),...forecastFields(values)};
  const key=JSON.stringify(payload);
  return <>
    <div className="dc-line">
      {Object.entries({reward:t('预计效果奖励 ¥','Expected rewards ¥'),users:t('预计有效新增','Forecast activations'),unit:t('每人净贡献 ¥（未扣博主费）','Contribution per user before fees ¥')}).map(([field,label])=>
        <label key={field}>{label} <input required className="form-input" type="number" min="0" step={field==='users'?1:0.01} value={values[field]}
          onChange={e=>setValues({...values,[field]:e.target.value})}/></label>)}
      <button type="button" disabled={!ready} className={secondary} onClick={async()=>{
        try {setResponse({key,...await api.lossEstimate(market,payload)});} catch(e) {setResponse({key,error:e.message});}
      }}>{t('测算亏损预留','Estimate reserve')}</button>
    </div>
    {ready && response?.key===key && <p className={response.fits?'dc-stats':'dc-risk'}>{response.error ||
      <>{t('总费用','Total cost')} {money(response.quote)} · {t('预计亏损','Forecast loss')} {money(response.base)} · {t('需预留','Reserve')} {money(response.reserved)} / {money(response.available)} · n={response.n}
      {!response.fits && t(' · 请缩减投放或重新议价',' · Reduce scale or renegotiate')}</>}</p>}
  </>;
}
export const forecastFields = v => ({reward:cents(v.reward),expected_users:Number(v.users),unit_value:cents(v.unit)});

function Allocation({rows,data,act,t}) {
  const offers=rows.filter(r=>r.agreed && !r.placement_id)
    .map(r=>({r,c:data.creators.find(c=>c.id===r.channel_id && !c.block && c.strategy?.pilot===r.cohort)}))
    .filter(({c})=>c);
  if (!offers.length || data.goal!=='growth' || !data.policy?.loss || data.batch?.status!=='open') return null;
  return <details>
    <summary>{t('按预计拉新量自动分配','Allocate by projected activations')} · {offers.length}</summary>
    <p>{t('按预计新增从高到低登记能放进预算的合作。超额和零新增的报价跳过。仅记入合作台账，不发信或付款。','Record affordable offers in descending order of activations. Zero-growth and over-budget offers are skipped. No messages or payments.')}</p>
    <form onSubmit={e=>{
      e.preventDefault();
      const f=new FormData(e.currentTarget);
      act({action:'allocate_blind',cohort:rows[0].cohort,batch_id:data.batch.id,confirmed:true,
        offers:offers.map(({c,r})=>({
          id:c.id,version:c.version,fingerprint:c.fingerprint,quote:r.agreed,
          ...forecastFields({reward:f.get(r.id+'reward'),users:f.get(r.id+'users'),unit:f.get(r.id+'unit')})
        }))});
    }}>
      {offers.map(({r})=><div key={r.id} className="dc-line">
        <b>{r.name} · {money(r.agreed)}</b>
        {Object.entries({reward:t('预计奖励 ¥','Rewards ¥'),users:t('预计新增','Activations'),unit:t('人均净贡献 ¥','Contribution per user ¥')}).map(([key,label])=>
          <label key={key}>{label} <input className="form-input" type="number" required min="0" step={key==='users'?1:0.01} name={r.id+key}/></label>)}
      </div>)}
      <button className={primary}>{t('按剩余额度分配并登记','Allocate and record within budget')}</button>
    </form>
  </details>;
}

export function BlindAdmin({data,t,act}) {
  const plan=data.strategy?.plan;
  const {cases,groups,enabled}=data.blind;
  return <section className="card dc-creator">
    <h3 className="section-title">{t('独立议价实验','Blinded negotiation study')}</h3>
    <p>{t('随机抽取等量 P1、P2、P3，后台冻结评分。管理员先完成盲审并开启 P3 批次，谈判人员用独立账号登录。奖励方案只填内部编号，不填写系数。','Draw equal numbers from each tier and freeze scores. Review the picks and open a P3 batch before using a separate negotiator login. Enter only a reward plan reference.')}</p>
    {!enabled && <p className="dc-risk">{t('尚未配置独立的 NEGOTIATOR_EMAIL 和 NEGOTIATOR_PASSWORD。','Configure separate NEGOTIATOR_EMAIL and NEGOTIATOR_PASSWORD credentials.')}</p>}
    {!plan ? <p>{t('请先开启赛道策略。','Enable a track strategy first.')}</p> :
      <form className="dc-line" onSubmit={e=>{
        e.preventDefault();
        const f=new FormData(e.currentTarget);
        act({action:'track_sample',design:'blind',size:Number(f.get('size')),track:f.get('track'),terms:f.get('terms'),followups:Number(f.get('followups'))});
      }}>
        <label>{t('赛道','Track')} <select className="form-input" name="track" defaultValue={plan.main}>{plan.tracks.map(r=><option key={r.id}>{r.id}</option>)}</select></label>
        <label>{t('每档人数','Per tier')} <input className="form-input" type="number" min="1" max="20" required defaultValue="2" name="size"/></label>
        <label>{t('统一跟进次数','Common follow-ups')} <input className="form-input" type="number" min="0" max="10" required defaultValue="1" name="followups"/></label>
        <label>{t('奖励方案编号','Reward plan ID')} <input className="form-input" maxLength="60" required name="terms"/></label>
        <button className={primary} disabled={!enabled}>{t('创建盲测','Start study')}</button>
      </form>}
    {[...new Set(cases.map(c=>c.cohort))].map(id=>{
      const rows=cases.filter(c=>c.cohort===id);
      return <div className="dc-creator" key={id}>
        <b>{rows[0].terms} · {rows[0].created_at.slice(0,10)} · {rows[0].weeks} {t('周','weeks')}</b>
        {groups.filter(g=>g.cohort===id).map(g=><p key={g.tier+g.round}>{g.tier} · {t('轮次','Round')} {g.round} · {t('入组 / 联系 / 谈妥 / 签约 / 已结','Enrolled / contacted / agreed / signed / settled')} {[g.assigned,g.contacted,g.agreed,g.signed,g.settled].join(' / ')}
          <br/>{t('签约率','Signing rate')} {g.signRate==null?'—':(100*g.signRate).toFixed(1)+'%'} · {t('每单产出','Per settled deal')} {g.perDeal?.toFixed(2)??'—'} · {t('每位已联系博主产出','Per contact')} {g.perContact?.toFixed(2)??'—'}
          <br/>{t('已结预付区间','Settled prepayments')} {g.feeRange?.map(money).join(' – ')??'—'} · {t('有效结果','Results')} {g.settled?g.results:'—'} · {t('成本','Cost')} {money(g.cost)} · {t('单位成本','Unit cost')} {money(g.results?g.cost*(data.goal==='growth'?1:1000)/g.results:null)}
          {Object.entries(g.obstacles).map(([k,v])=><span key={k}> · {t(...outcomes[k])} {v}</span>)}</p>)}
        <details><summary>{t('谈判记录','Negotiation history')}</summary>{rows.map(r=><p key={r.id+r.round}>{r.name} · {t('轮次','Round')} {r.round} · {r.tier} · {r.original} · {t(...outcomes[r.state])} · {t('首次出价 / 对方报价 / 谈妥','Offer / ask / agreed')} {[r.first_offer,r.asking,r.agreed].map(money).join(' / ')} · {r.reason}</p>)}</details>
        <Allocation rows={rows} data={data} act={act} t={t}/>
        {rows.every(r=>r.finished_at && r.round===1) && rows.some(r=>['price','silent'].includes(r.state)) &&
          <button className={secondary} onClick={()=>act({action:'second_round',cohort:id})}>{t('启动第二轮人工谈判','Start second round')}</button>}
      </div>;
    })}
  </section>;
}


function Conversation({row,submit,t}) {
  const [outcome,setOutcome]=useState('agreed');
  const send = fields => submit({id:row.id,round:row.round,state:row.state,done:row.done,...fields});
  return <section className="card dc-creator">
    <h3>{row.name}</h3>
    <p>{row.email} {row.youtube && <a href={'https://www.youtube.com/channel/'+encodeURIComponent(row.youtube)} target="_blank" rel="noreferrer">YouTube</a>}</p>
    <p className="dc-stats">{t('方案','Plan')} {row.terms} · {row.weeks} {t('周','weeks')} · {t('轮次','Round')} {row.round} · {t('跟进','Follow-ups')} {row.done}/{row.limit}</p>
    {row.state==='ready' ? <form className="dc-line" onSubmit={e=>{
      e.preventDefault();
      send({action:'contact',offer:cents(new FormData(e.currentTarget).get('offer'))});
    }}>
      <label>{t('首次出价 ¥','First offer ¥')} <input name="offer" className="form-input" required type="number" min="0.01" step="0.01"/></label>
      <button className={primary}>{t('已人工联系，记录出价','Log manual contact')}</button>
    </form> : <>
      <div className="dc-line">{t('首次出价','First offer')} {money(row.first_offer)}
        {row.done<row.limit && <button className={secondary} onClick={()=>send({action:'follow'})}>{t('记录一次跟进','Log follow-up')}</button>}
      </div>
      <form className="dc-line" onSubmit={e=>{
        e.preventDefault();
        const f=new FormData(e.currentTarget);
        send({action:outcome,reason:f.get('reason'),asking:f.get('ask')?cents(f.get('ask')):null,
          agreed:outcome==='agreed'?cents(f.get('agreed')):undefined});
      }}>
        <label>{t('本轮结果','Outcome')} <select className="form-input" value={outcome} onChange={e=>setOutcome(e.target.value)}>
          {['agreed','price','silent','declined','optout'].map(k=><option key={k} value={k} disabled={k==='silent' && row.done<row.limit}>{t(...outcomes[k])}</option>)}
        </select></label>
        <label>{t('对方报价 ¥','Asking price ¥')} <input className="form-input" name="ask" type="number" min="0.01" step="0.01"/></label>
        {outcome==='agreed' && <label>{t('谈妥预付费 ¥','Agreed prepayment ¥')} <input className="form-input" name="agreed" type="number" min="0.01" step="0.01" required/></label>}
        <label>{t('原因','Reason')} <input name="reason" className="form-input" maxLength={300} required={outcome!=='agreed'}/></label>
        <button className={primary}>{t('结束本轮','Close round')}</button>
      </form>
    </>}
  </section>;
}

export default function NegotiationDesk({onLogout}) {
  const {lang}=useI18n();
  const t=(zh,en)=>lang==='zh'?zh:en;
  const [market,setMarket]=useState('PK');
  const [items,setItems]=useState([]);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(true);
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    let live=true;
    setBusy(true);
    setItems([]);
    setError('');
    api.blind(market).then(r=>{if(live) setItems(r.items);})
      .catch(e=>{if(live) setError(e.message);})
      .finally(()=>{if(live) setBusy(false);});
    return ()=>{live=false;};
  },[market,refresh]);
  async function submit(body) {
    setBusy(true);
    try {
      await api.recordBlind(market,body);
      setRefresh(n=>n+1);
    } catch (e) {setError(e.message);setBusy(false);}
  }
  return <main className="page-container decisions">
    <div className="page-header dc-line">
      <h2>{t('人工谈判','Negotiations')}</h2>
      <select aria-label={t('市场','Market')} disabled={busy} className="form-input" value={market} onChange={e=>setMarket(e.target.value)}>
        {['PK','IN','BD'].map(m=><option key={m}>{m}</option>)}
      </select>
      <button className={secondary} disabled={busy} onClick={()=>setRefresh(n=>n+1)}>{t('刷新','Refresh')}</button>
      <button className={secondary} onClick={onLogout}>{t('退出登录','Log out')}</button>
    </div>
    <p>{t('请自行沟通后登记。这里不会发信、签约或付款。','Log conversations after manual outreach. This desk cannot send, sign or pay.')}</p>
    {error && <p role="alert" className="dc-risk">{error}</p>}
    {busy ? '…' : !items.length && !error && <p>{t('当前没有可处理的谈判。','No available negotiations.')}</p>}
    <fieldset disabled={busy} style={{border:0,padding:0}}>
      {items.map(row=><Conversation key={row.id+row.round} row={row} submit={submit} t={t}/>)}
    </fieldset>
  </main>;
}
