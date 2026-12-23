import React,{useState} from 'react';
import {api} from '../api/client';
import {useI18n} from '../i18n';

export default function DispatchPanel({data,reload}) {
  const {lang}=useI18n();
  const tr=(zh,en)=>lang==='zh'?zh:en;
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const names={plan:tr('选词','Plan'),search:tr('搜索','Search'),contacts:tr('采集','Collect'),
    score:tr('评分','Score'),draft:tr('写信','Draft'),send:tr('排期','Schedule')};
  if(!data)return null;
  async function save(event) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    setBusy(true);setError('');
    try {
      await api.saveDispatch({workers:Number(form.get('workers')),minimum:Number(form.get('minimum')),
        stages:Object.fromEntries(Object.keys(names).map(key=>[key,Number(form.get(key))]))});
      await reload();
    } catch(e) {setError(e.message);}
    finally {setBusy(false);}
  }
  return <section className="card" style={{marginBottom:16}}>
    <h3>{tr('市场任务调度','Market task dispatch')}</h3>
    {error && <p role="alert">{error}</p>}
    <form onSubmit={save}><fieldset disabled={busy} style={{border:0,padding:0}}>
      <label>{tr('总并行任务数','Concurrent stages')} <input name="workers" type="number" min="1" max="16" required defaultValue={data.rules.workers}/></label>
      <label>{tr('学习最低博主数','Minimum creators for learning')} <input name="minimum" type="number" min="5" max="10000" required defaultValue={data.rules.minimum}/></label>
      <div style={{display:'flex',gap:12,flexWrap:'wrap',margin:'12px 0'}}>
        {Object.entries(names).map(([key,name])=><label key={key}>{name} <input name={key} type="number" min="1" max="16" required defaultValue={data.rules.stages[key]} style={{width:55}}/></label>)}
      </div>
      <button className="btn btn-secondary btn-sm">{tr('保存调度设置','Save dispatch settings')}</button>
    </fieldset></form>
    <p>{tr('资源分配','Resource allocation')} · {data.allocation.map(row=>
      row.market+' '+(row.share*100).toFixed(1)+'%'+(row.learned?'':' '+tr('积累数据中','collecting data'))).join(' · ')}</p>
    {data.model_holds?.count>0 && <p>{tr('模型调用费用预留','Model call reservations')} · {'$'}{data.model_holds.usd.toFixed(4)}
      {' · '}{tr('未返回结果的调用保留预留，需核对账单。','Calls without confirmed results keep their reservations for billing review.')}</p>}
    <table style={{width:'100%'}}><thead><tr>
      {[tr('阶段','Stage'),tr('状态','Status'),tr('任务数','Jobs'),tr('平均等待秒','Mean wait, seconds'),tr('平均处理秒','Mean processing, seconds')].map(text=><th key={text}>{text}</th>)}
    </tr></thead><tbody>{data.jobs.map(row=><tr key={row.stage+row.status}>
      <td>{names[row.stage]}</td><td>{row.status}</td><td>{row.count}</td>
      <td>{row.wait_seconds?.toFixed(1) ?? '—'}</td><td>{row.work_seconds?.toFixed(1) ?? '—'}</td>
    </tr>)}</tbody></table>
  </section>;
}
