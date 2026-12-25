import React,{useState} from 'react';
import {api} from '../api/client';

const money=cents=>'¥'+(cents/100).toFixed(2);

export function PaymentDesk({data,act,t}) {
  const [error,setError]=useState('');
  const orders=data.placements.filter(p=>p.goal===data.goal);
  const pending=data.payments.filter(r=>r.state==='pending');
  async function upload(e) {
    const file=e.target.files[0];
    e.target.value='';
    if (!file) return;
    try {
      const items=JSON.parse(await file.text());
      if (!Array.isArray(items)) throw Error();
      setError('');
      await act({action:'payment_import',items});
    } catch {setError(t('请选择付款流水 JSON 数组文件','Choose a JSON array of confirmed debits'));}
  }
  const reasons={beneficiary:t('收款方或订单未核实','Unverified beneficiary or order'),amount:t('金额不符','Amount differs'),
    ambiguous:t('多个账目可匹配','Multiple possible entries'),multiple_debits:t('多笔流水待拆分','Multiple debits need review'),
    missing_evidence:t('缺少对应账目','Missing book entry'),claimed_book_entry:t('对应账目已核销','Book entry already reconciled')};
  return <section className="card">
    <h3>{t('付款对账','Payment reconciliation')}</h3>
    <label>{t('导入已支付流水（JSON）','Import confirmed debits (JSON)')} <input type="file" accept=".json" onChange={upload}/></label>
    {error && <p role="alert">{error}</p>}
    <p>{t('待复核','Pending review')} {pending.length} · {t('待归属支出','Unassigned spend')} {money(pending.reduce((n,r)=>n+r.suspense,0))}</p>
    {pending.map(r=><details key={r.id}><summary>#{r.id} · {r.reference} · {money(r.cents)} · {reasons[r.reason]}</summary>
      <p>{r.source} · {r.payee} · {r.paid} · {r.currency} {(r.minor/100).toFixed(2)} · {t('待归属','Unassigned')} {money(r.suspense)}</p>
      <form className="dc-line" onSubmit={e=>{
        e.preventDefault();
        const fields=new FormData(e.target);
        act({action:'payment_resolve',id:r.id,placement_id:fields.get('order'),decision:fields.get('decision'),note:fields.get('note')});
      }}>
        <select required name="order" defaultValue={r.related || ''} aria-label={t('对应合作','Placement')}>
          <option value="">{t('选择对应合作','Select placement')}</option>
          {orders.map(p=><option key={p.id} value={p.id}>{p.name} · {p.signed_at.slice(0,10)} · {p.id}</option>)}
        </select>
        <select required name="decision" defaultValue="" aria-label={t('核对结果','Treatment')}>
          <option value="">{t('选择核对结果','Select treatment')}</option>
          {r.reason==='amount' && <option value="replace">{t('以实付更正该笔账目','Correct this entry to the paid amount')}</option>}
          <option value="included">{t('已包含在合作费用内','Already included in placement cost')}</option>
          <option value="extra">{t('确认是独立额外支出','Confirmed separate additional expense')}</option>
        </select>
        <input required maxLength={500} name="note" placeholder={t('核对依据','Review evidence')}/>
        <button className="btn btn-secondary btn-sm">{t('确认归属','Confirm reconciliation')}</button>
      </form>
    </details>)}
    {!!data.payments.length && <details><summary>{t('已核对流水','Reconciled debits')}</summary>
      {data.payments.filter(r=>r.state!=='pending').map(r=><p key={r.id}>#{r.id} · {r.reference} · {money(r.cents)} · {r.related} · {t('费用调整','Cost adjustment')} {money(r.delta)} {r.note}</p>)}
    </details>}
  </section>;
}

export function PaymentAccount({p,act,t}) {
  const [history,setHistory]=useState(null);
  const [error,setError]=useState('');
  return <details><summary>{t('收款方与周报版本','Beneficiary and weekly revisions')}</summary>
    <p>{t('合作编号','Placement ID')} {p.id}</p>
    <form className="dc-line" onSubmit={e=>{e.preventDefault();act({action:'payment_payee',goal:p.goal,id:p.id,payee:new FormData(e.target).get('payee')});}}>
      <label>{t('已核实的收款方标识','Verified beneficiary ID')} <input required name="payee" defaultValue={p.payee || ''} maxLength={128}/></label>
      <button className="btn btn-secondary btn-sm">{t('保存','Save')}</button>
    </form>
    {p.deal_id && <button className="btn btn-secondary btn-sm" onClick={async()=>{
      try {setHistory(await api.weeklyHistory(p.market,p.id));setError('');} catch(e){setError(e.message);}
    }}>{t('查看周报修订','View weekly revisions')}</button>}
    {error && <p role="alert">{error}</p>}
    {history?.length===0 && <p>{t('尚无版本记录','No revisions recorded')}</p>}
    {history?.map((v,i)=><details key={i}><summary>{v.at}</summary>
      {[v.before,v.after].map((rows,index)=><p key={index}>{index?t('修订后','After'):t('修订前','Before')} ·
        {rows.map(w=>[w.pay_date,w.amount_pkr,w.users_cumulative??'—'].join(' / ')).join(' · ')}</p>)}
    </details>)}
  </details>;
}
