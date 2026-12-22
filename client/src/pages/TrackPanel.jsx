import React, { useState } from 'react';
import { api } from '../api/client';

const money = n => n == null ? '—' : '¥' + (n / 100).toFixed(2);
const labels = {
  main: ['主力 60%', 'Main 60%'], manual: ['人工推荐', 'Local picks'], transfer: ['跨市场', 'Transferred'],
  unknown: ['未知探索 10%', 'Unknown 10%'], core: ['核心词', 'Core'], games: ['手游', 'Games'],
  android: ['手机工具', 'Android'], study: ['学习工具', 'Study'], other: ['未归类','Unmapped'],
  blind: ['独立议价','Blind study'], rule: ['规则分', 'Rule score'], model: ['模型分', 'Model score'],
  runs: ['连续完整搜索次数','Consecutive runs'], terms: ['至少尝试多少个搜索词','Distinct terms'],
  hits: ['每轮最少命中','Minimum hits per run'], low: ['饱和时新增占比上限 %','Maximum new share %'],
  high: ['低合格率时新增占比下限 %','Minimum new share %'], qualified: ['合格率上限 %','Maximum qualified %'],
  perBand: ['每段自动抽样人数','Automatic picks per band'], pilotPercent: ['单人试投占月预算上限 %','Pilot cap % of month'],
  cooldown: ['更替后冷却天数','Cooldown days'],
  configured: ['策略已保存','Settings saved'], switch: ['主力更替','Main changed'], search: ['搜索','Search'],
  trial: ['已抽样','Sampled'], revisit: ['恢复探索','Revisit'], weights: ['更新权重','Weights deployed'],
  rollback: ['回滚权重','Weights reverted'], saturated: ['新人稀少','Few new creators'], weak: ['合格率低','Low qualification'],
};
export const trackName = (id,t) => Object.hasOwn(labels,id) ? t(...labels[id]) : id;

export default function TrackPanel({data,act,t}) {
  const s = data.strategy;
  const p = s.plan;
  const name = id => trackName(id,t);
  const [tracks,setTracks] = useState(p?.tracks || s.tracks);
  const [profile,setProfile] = useState(p?.profile || '');
  const [target,setTarget] = useState(data.market);
  const [indonesia,setIndonesia] = useState('');
  const evidence = target === 'ID' ? indonesia : profile;
  const [preview,setPreview] = useState(null);
  const [error,setError] = useState('');
  const [waiting,setWaiting] = useState(false);
  const options = p?.options || s.defaults;
  const change = (i,patch) => setTracks(tracks.map((r,j) => i===j ? {...r,...patch} : r));
  async function generate() {
    setWaiting(true); setError(''); setPreview(null);
    try { setPreview(await api.trackProfile(data.market,{target,goal:data.goal,evidence})); }
    catch (e) { setError(e.message); }
    finally { setWaiting(false); }
  }
  function save(e) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    act({action:'tracks',revision:p?.revision,main:p?.main || f.get('main'),profile,
      options:Object.fromEntries(Object.keys(options).map(k => [k,Number(f.get(k))])),
      tracks:tracks.map(r => ({...r,terms:r.terms.map(x=>x.trim()).filter(Boolean)}))});
  }
  return <div className="dc-track">
    <section className="card">
      <h3 className="section-title">{t('主力赛道','Main track')} · {p ? name(p.main) : t('尚未开启','Not enabled')}</h3>
      <p className="section-hint">{t('按首次发现词归类。主力保留 60%，人工与跨市场合用 30%，其余 10% 探索新方向。更换主力时仅转移未用余额。','First discovery defines a track. The main track keeps 60%, local and transferred ideas share 30%, unknowns keep 10%. Only unused funds transfer.')}</p>
      {p && <>
        <div className="dc-budgets">{Object.entries(s.totals).map(([id,b]) => <div key={id}>
          <b>{name(id)}</b><div className="dc-stats">{t('可用','Available')} {money(b.left)}</div>
          <progress aria-label={name(id)} max={b.cap || 1} value={Math.min(b.used,b.cap)} />
          <div className="dc-stats">{money(b.used)} / {money(b.cap)}</div>
        </div>)}</div>
        <p>{t('连续命中更替条件','Consecutive triggers')} {p.streak.length} / {p.options.runs}</p>
        {s.perTrack.map(r => <p className="dc-stats" key={r.id}>{name(r.id)} · {name(r.bucket)} · {r.n} {t('位已结算博主','settled creators')} · {t('单位成本','Unit cost')} {money(r.unit_cost)}</p>)}
        {Object.entries(p.models).map(([id,m]) => <p key={id}>{id} · {t('匹配 / 表现 / 可信','Fit / performance / confidence')} {m.weights.join(' / ')} · n={m.n}</p>)}
      </>}
      <h4>{t('其他市场已验证的方向','Evidence from other markets')}</h4>
      {!s.foreign.length && <p className="dc-stats">{t('暂无通过成本和单人影响检查的样本。','No track has passed both cost and sensitivity checks yet.')}</p>}
      {s.foreign.map(f => <p key={f.source+f.track}>{f.source} → {name(f.track)} · {f.creators} {t('位博主','creators')} · {f.results} {t('次有效结果','results')}</p>)}
    </section>

    <section className="card">
      <h3 className="section-title">{t('市场画像与搜索词','Local evidence and search terms')}</h3>
      <p className="section-hint">{t('填写本地资料、来源与日期。预览会调用模型。印尼只提供方案预览。','Include local sources and dates. Preview calls the model. Indonesia is preview only.')}</p>
      <textarea aria-label={t('本地证据','Local evidence')} className="form-input" maxLength={1500} rows={3} value={evidence}
        onChange={e => {setPreview(null); (target === "ID" ? setIndonesia : setProfile)(e.target.value);}} />
      <div className="dc-line">
        <select className="form-input" aria-label={t('预览市场','Preview market')} value={target} onChange={e => {setPreview(null);setTarget(e.target.value);}}>
          <option>{data.market}</option><option value="ID">{t('印尼预览','Indonesia preview')}</option>
        </select>
        <button type="button" className="btn btn-secondary btn-sm" disabled={waiting || !evidence.trim()} onClick={generate}>{t('生成画像假设','Preview hypothesis')}</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {preview && <div><b>{preview.target}</b><p>{preview.hypothesis}</p><p>{preview.counterexample}</p>
        <p>{preview.terms.join(' · ')}</p>
        {preview.target === data.market && <button type="button" className="btn btn-secondary btn-sm" onClick={() => setProfile([profile,preview.hypothesis,preview.counterexample].join('\n').slice(0,1500))}>{t('加入本地画像','Append to local profile')}</button>}
      </div>}
      {target==='ID' && <p className="dc-stats">{t('印尼资料独立预览，不会写入当前市场。','Indonesia evidence is isolated and cannot change the selected market.')}</p>}
      <form onSubmit={save}>
        <p className="section-hint">{t('用英文逗号分隔搜索词。相同赛道在不同国家使用相同标识。未勾选人工推荐的赛道按跨市场证据或未知探索处理。','Separate terms with commas. Reuse track IDs across markets. Unchecked tracks use foreign evidence or the unknown pool.')}</p>
        {tracks.map((r,i) => <div key={i} className="dc-line">
          {p?.tracks[i] || s.tracks?.[i] ? <b>{name(r.id)} ({r.id})</b> :
            <input className="form-input" required pattern="[a-z][a-z0-9_\-]{1,23}" placeholder="track_id" value={r.id} onChange={e=>change(i,{id:e.target.value})}/>}
          <input className="form-input dc-note" aria-label={r.id+' '+t('搜索词','terms')} required value={r.terms.join(',')} onChange={e=>change(i,{terms:e.target.value.split(/[,，]/)})} />
          <label><input type="checkbox" checked={r.manual} onChange={e=>change(i,{manual:e.target.checked})} /> {t('人工推荐','Local pick')}</label>
        </div>)}
        <div className="dc-line">
          <button type="button" className="btn btn-secondary btn-sm" disabled={tracks.length>=12} onClick={()=>setTracks([...tracks,{id:'',terms:[],manual:false}])}>{t('添加赛道','Add track')}</button>
          {!p && <label>{t('初始主力','Initial main')} <select name="main" className="form-input">{tracks.map(r=><option key={r.id} value={r.id}>{name(r.id)}</option>)}</select></label>}
        </div>
        <details><summary>{t('更替与试投条件','Switch and pilot thresholds')}</summary>
          <div className="dc-line">{Object.entries(options).map(([k,v]) => <label key={k}>{name(k)} <input className="form-input" type="number" required name={k} defaultValue={v} min="0"/></label>)}</div>
        </details>
        {!data.policy?.rule && <p className="dc-risk">{t('请先在成本风控配置月预算和成本上限。','Set monthly and unit limits in Cost controls first.')}</p>}
        {tracks.some(r => r.terms.filter(k=>k.trim()).length < options.terms) &&
          <p className="dc-risk">{t('部分赛道的词数少于更替条件。请补充不同搜索词，否则无法自动判断该赛道饱和。','Some tracks lack enough terms to detect saturation. Add distinct phrases.')}</p>}
        <button className="btn btn-primary btn-sm" disabled={!data.policy?.rule || waiting || target==='ID'}>{p?t('保存并重置连续搜索计数','Save and reset search streak'):t('开启赛道策略','Enable track strategy')}</button>
      </form>
    </section>

    {p && <section className="card">
      <h3 className="section-title">{t('小额试投与长期对照','Pilots and longitudinal comparison')}</h3>
      <p className="section-hint">{t('分层试投按原始模型分随机抽样。对照实验先随机分组，再分别用纯规则分和模型分选人。两组共用发现与安全筛查。抽中后进入待复核，签约受 P3 批次和单人上限约束。','Sample by original score or randomly split a shared pool before ranking each half by rule or model alone. Both share discovery and safety checks. Picks enter review with P3 and per-creator caps.')}</p>
      <form className="dc-line" onSubmit={e=>{
        e.preventDefault();
        const f=new FormData(e.currentTarget);
        act({action:'track_sample',track:f.get('track'),design:f.get('design'),size:Number(f.get('size'))});
      }}>
        <select name="track" aria-label={t('试投赛道','Pilot track')} className="form-input" defaultValue={p.main}>{p.tracks.map(r=><option key={r.id} value={r.id}>{name(r.id)}</option>)}</select>
        <select name="design" aria-label={t('抽样方式','Sampling method')} className="form-input"><option value="stratified">{t('分层随机','Stratified')}</option><option value="compare">{t('规则与模型','Rule vs model')}</option></select>
        <label>{t('每组人数','Per group')} <input className="form-input" type="number" min={1} max={20} name="size" required defaultValue={p.options.perBand}/></label>
        <button className="btn btn-primary btn-sm">{t('抽取试投名单','Draw pilot sample')}</button>
      </form>
      {s.trials.map(r=><div className="dc-creator" key={r.track+r.arm+r.weeks}>
        <b>{name(r.track)} · {name(r.arm)} · {r.weeks} {t('周','weeks')}</b>
        <p>{t('分组 / 抽中 / 联系 / 签约 / 结算','Assigned / picked / sent / signed / settled')} {[r.assigned,r.selected,r.contacted,r.signed,r.settled].join(' / ')}</p>
        <p>{t('费用','Cost')} {money(r.cost)} · {t('有效结果','Results')} {r.results} · {t('单位成本','Unit cost')} {money(r.unit_cost)} · {t('剔除一人后最高成本','Worst cost excluding one')} {money(r.max_without_one)}</p>
        {r.repeat?.n>0 && <p>{t('复投笔数 / 费用 / 有效结果','Repeat orders / cost / results')} {r.repeat.n} / {money(r.repeat.cost)} / {r.repeat.results}</p>}
      </div>)}
      <h4>{t('策略记录','Strategy history')}</h4>
      {s.events.map(({id,kind,at,details:d})=><p className="dc-stats" key={id}>{at.slice(0,10)} · {name(kind)} · {name(d.track || d.main || d.from)}
        {d.to && ' → '+name(d.to)} {d.reason && name(d.reason)} {d.hits!=null && (d.ok ? t('命中 / 新增 / 合格 ','Hits / new / qualified ')+[d.hits,d.added,d.qualified ?? '—'].join(' / ') : t('未完整执行','Incomplete'))} {d.count!=null && ' × '+d.count}</p>)}
    </section>}
  </div>;
}
