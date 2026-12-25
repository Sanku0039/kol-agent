import React,{useState} from 'react';
import {api} from '../api/client';

export default function ContactPreferences({data,channels,load}) {
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const names=new Map(channels.map(c=>[c.id,c.channel_name || c.name || c.id]));
  async function submit(e) {
    e.preventDefault();
    const form=e.target, fields=new FormData(form);
    setBusy(true);
    setError('');
    try {
      await api.confirmContactIdentity({a:fields.get('a'),b:fields.get('b'),kind:fields.get('kind'),
        evidence:fields.get('evidence'),confirmed:true});
      form.reset();
      await load();
    } catch(e) {setError(e.message);}
    finally {setBusy(false);}
  }
  return <details className="card">
    <summary>持续联系偏好 · {data.stops.length} 条停止记录 · {data.consents.length} 条恢复授权</summary>
    <p>停止记录持续生效。对方从已核实的邮箱明确同意恢复联系后，系统记录原始回信，恢复对应频道和邮箱的候选资格。</p>
    {data.stops.map(s=><details key={s.id}><summary>{names.get(s.channel_id) || s.channel_id} · {s.email} ·
      {({email:'仅此邮箱',channel:'此频道',creator:'本人及已核实关联频道'})[s.scope]}</summary>
      <p>{s.at}</p><blockquote style={{whiteSpace:'pre-wrap'}}>{s.body}</blockquote>
      {data.consents.filter(c=>c.stop_id===s.id).map(c=><div key={c.reply_id+c.channel_id+c.email}>
        <b>恢复授权 · {names.get(c.channel_id) || c.channel_id} · {c.email}</b>
        <p>{c.at} · 回信编号 {c.reply_id}</p><blockquote style={{whiteSpace:'pre-wrap'}}>{c.body}</blockquote>
      </div>)}
    </details>)}
    <details><summary>登记已核实的关联频道</summary>
      <p>同名频道可在此核实。公开互链、本人确认或代理确认均需记录依据。</p>
      <form onSubmit={submit} style={{display:'grid',gap:10}}>
        {['a','b'].map((field,i)=><label key={field}>{i?'关联频道':'原频道'}
          <select required name={field} defaultValue="" className="form-input">
            <option value="">选择频道</option>
            {channels.map(c=><option key={c.id} value={c.id}>{names.get(c.id)} · {c.id}</option>)}
          </select>
        </label>)}
        <label>核实方式<select required name="kind" className="form-input">
          <option value="public_link">频道公开互链</option><option value="confirmed_owner">本人确认</option><option value="confirmed_agency">代理确认</option>
        </select></label>
        <label>核实依据<input required maxLength={1000} name="evidence" className="form-input" placeholder="公开链接或回信编号与确认内容"/></label>
        <label><input type="checkbox" required/> 已核实频道归属或代理关系</label>
        <button disabled={busy} className="btn btn-secondary btn-sm">保存关联依据</button>
      </form>
    </details>
    {data.links.map(l=><p key={l.a+l.b}>{names.get(l.a) || l.a} ↔ {names.get(l.b) || l.b} · {l.kind} · {l.evidence}</p>)}
    {error && <p role="alert">{error}</p>}
  </details>;
}
