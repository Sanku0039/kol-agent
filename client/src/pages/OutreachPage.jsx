import ContactPreferences from './ContactPreferences';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import { useToast } from '../components/Toast';
import { Link } from 'react-router-dom';
import { useI18n } from '../i18n';
import DealForm from '../components/DealForm';
import ShowMore, { useShown } from '../components/ShowMore';
import { autoSendText } from '../utils/kolStage';

const NONE = [];

const TIER_BADGE = { P1: 'badge-green', P2: 'badge-orange', P3: 'badge-gray' };
const STATUS_BADGE = {
  draft: 'badge-gray', scheduled: 'badge-purple', pending: 'badge-purple', sending: 'badge-purple',
  sent: 'badge-blue', delivered: 'badge-blue', opened: 'badge-blue', replied: 'badge-green', failed: 'badge-red', needs_check: 'badge-red',
};
// Markets are handled separately: each has its own wallets (JazzCash in
// Pakistan, UPI in India, bKash in Bangladesh). Unknown-country creators
// only show under "all" and are never sent.
const MARKETS = ['PK', 'IN', 'BD'];
const COUNTRY_TABS = ['all', ...MARKETS];
const marketOf = (country) => (MARKETS.includes(country) ? country : null);
const inCountry = (item, c) => c === 'all' || item.country === c;

// Same counters the server returns, recomputed for one market.
function statsFor(items) {
  const st = (s) => items.filter(i => i.contact?.status === s).length;
  return {
    with_email: items.filter(i => i.email).length,
    need_manual: items.filter(i => !i.email && i.contacts_checked).length,
    unchecked: items.filter(i => !i.contacts_checked).length,
    drafting: items.filter(i => i.draft_status === 'pending').length,
    drafts: st('draft'),
    scheduled: st('scheduled') + st('pending') + st('sending'),
    sent: st('sent') + st('delivered') + st('opened'),
    replied: st('replied'),
    failed: st('failed'),
  };
}

const INTENT_BADGE = {
  willing: 'badge-green', question: 'badge-blue', decline: 'badge-red', auto_reply: 'badge-gray', other: 'badge-gray',
};
const TIERS = ['P1', 'P2', 'P3'];

// Sent → replied → willing → reached us on chat → deal, per priority tier.
// This is the table that tells whether the AI's P1/P2/P3 ranking holds up.
export function Funnel({ items, t }) {
  const sent = items.filter(i => i.contact?.sent_at);
  if (!sent.length) return null;
  const row = (list) => ({
    sent: list.length,
    replied: list.filter(i => i.contact.reply_at || i.contact.status === 'replied').length,
    willing: list.filter(i => i.contact.reply_analysis?.intent === 'willing').length,
    contacted: list.filter(i => i.contact.contacted_at).length,
    cooperated: list.filter(i => i.contact.cooperated_at).length,
  });
  const cols = ['sent', 'replied', 'willing', 'contacted', 'cooperated'];
  const cell = (r, k) => (k === 'sent' || !r.sent ? r[k] : `${r[k]} (${Math.round((r[k] / r.sent) * 100)}%)`);
  const rows = [...TIERS.map(p => [p, row(sent.filter(i => i.priority === p))]).filter(([, r]) => r.sent), ['all', row(sent)]];
  return (
    <section className="card" style={{ marginBottom: 16 }}>
      <h3 className="section-title">{t('outreach.funnel_title')}</h3>
      <p className="section-hint">{t('outreach.funnel_hint')}</p>
      <div className="table-container">
        <table>
          <thead>
            <tr>
              <th>{t('outreach.col_priority')}</th>
              {cols.map(k => <th key={k}>{t(`outreach.funnel_${k}`)}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map(([p, r]) => (
              <tr key={p}>
                <td style={p === 'all' ? { fontWeight: 700 } : undefined}>{p === 'all' ? t('outreach.funnel_total') : <span className={`badge ${TIER_BADGE[p]}`}>{p}</span>}</td>
                {cols.map(k => <td key={k} style={{ fontSize: 13 }}>{cell(r, k)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// Two ticks the operator sets by hand after the email: they reached us on
// WhatsApp / Telegram, then the deal was agreed. Saved to the database.
// Ticking "cooperated" opens the deal form (APP ID, date, prepay), so the
// weekly backend export can be matched to this creator later.
function StageCell({ item, t, onChanged }) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const [dealForm, setDealForm] = useState(false);
  const c = item.contact;
  async function set(patch) {
    setSaving(true);
    try {
      await api.setOutreachStage(c.id, patch);
      await onChanged();
      if (patch.cooperated === true) setDealForm(true);
    } catch (e) {
      toast.error(e.message);
    }
    setSaving(false);
  }
  const box = (key, checked, label) => (
    <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 13, whiteSpace: 'nowrap' }} title={checked ? fmtTime(checked) : undefined}>
      <input type="checkbox" checked={!!checked} disabled={saving} onChange={e => set({ [key]: e.target.checked })} aria-label={`${label} · ${item.channel_name}`} />
      {label}
    </label>
  );
  return (
    <div style={{ display: 'flex', gap: 12 }}>
      {box('contacted', c.contacted_at, t('outreach.stage_contacted'))}
      {box('cooperated', c.cooperated_at, t('outreach.stage_cooperated'))}
      {dealForm && (
        <DealForm creators={[item]} presetChannelId={item.channel_id} note={t('deals.form_from_outreach')} t={t} onClose={() => setDealForm(false)} />
      )}
    </div>
  );
}

// A row of the sent log. "View email" opens exactly what went out (subject +
// body as sent, signature included) underneath the row.
function SentRow({ item: i, t, onChanged }) {
  const [open, setOpen] = useState(false);
  // The overview leaves sent bodies out; fetched the first time it's opened.
  const [email, setEmail] = useState(null);
  const [emailError, setEmailError] = useState(null);
  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next && !email) {
      setEmailError(null);
      try { setEmail(await api.getOutreachEmail(i.contact.id)); } catch (e) { setEmailError(e); }
    }
  }
  return (
    <>
      <tr>
        <td><TierBadge item={i} /></td>
        <td><CountryTag country={i.country} t={t} /></td>
        <td>
          <a href={i.channel_url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)' }}>{i.channel_name}</a>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{i.email}</div>
        </td>
        <td>
          <span className={`badge ${STATUS_BADGE[i.contact.status] || 'badge-gray'}`} style={{ whiteSpace: 'nowrap' }}>{t(`outreach.status_${i.contact.status}`)}</span>
          {i.contact.send_error && <div style={{ fontSize: 11, color: 'var(--danger)', marginTop: 4 }}>{i.contact.send_error}</div>}
        </td>
        <td style={{ fontSize: 13, whiteSpace: 'nowrap' }}>{fmtTime(i.contact.reply_at || i.contact.sent_at || i.contact.scheduled_send_at)}</td>
        <td>{i.contact.sent_at && <StageCell item={i} t={t} onChanged={onChanged} />}</td>
        <td>
          <button type="button" className="btn btn-secondary btn-sm" style={{ whiteSpace: 'nowrap' }} aria-expanded={open} onClick={toggle}>
            {open ? t('outreach.hide_email') : t('outreach.view_email')}
          </button>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={7} style={{ background: 'var(--bg-input)' }}>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>
              {t('outreach.sent_to', { email: i.email })} · {fmtTime(i.contact.sent_at || i.contact.scheduled_send_at)}
            </div>
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>{email?.subject || i.contact.subject}</div>
            {emailError ? (
              <p style={{ fontSize: 13, color: 'var(--danger)', margin: 0 }}>{emailError.message}</p>
            ) : email ? (
              <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13, lineHeight: 1.5, margin: 0 }}>{email.body}</pre>
            ) : (
              <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>{t('common.loading')}</p>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

// One creator's reply, read by the AI: willing or not, in one line, plus any
// WhatsApp / Telegram they left.
function ReplyCard({ item, t }) {
  const [open, setOpen] = useState(false);
  const a = item.contact.reply_analysis;
  const gmail = `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(`from:${item.email}`)}`;
  return (
    <div style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
        <TierBadge item={item} />
        <CountryTag country={item.country} t={t} />
        <a href={item.channel_url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)', fontWeight: 600 }}>{item.channel_name}</a>
        {a && <span className={`badge ${INTENT_BADGE[a.intent] || 'badge-gray'}`}>{t(`outreach.intent_${a.intent}`)}</span>}
        {(a?.their_contacts?.whatsapp || []).map(w => (
          <a key={w} href={`https://wa.me/${w.replace(/\D/g, '')}`} target="_blank" rel="noopener noreferrer" className="badge badge-green">WhatsApp {w}</a>
        ))}
        {(a?.their_contacts?.telegram || []).map(tg => (
          <a key={tg} href={`https://${tg}`} target="_blank" rel="noopener noreferrer" className="badge badge-blue">Telegram {tg.replace('t.me/', '@')}</a>
        ))}
        <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-muted)' }}>{fmtTime(item.contact.reply_at)}</span>
      </div>
      {a ? (
        <p style={{ fontSize: 13, margin: 0 }}>{a.summary_zh}</p>
      ) : (
        <p style={{ fontSize: 12, margin: 0, color: 'var(--text-muted)' }}>{t('outreach.reply_not_analyzed')}</p>
      )}
      <div style={{ display: 'flex', gap: 12, marginTop: 6, fontSize: 12 }}>
        {item.contact.reply_content && (
          <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-secondary)', fontSize: 12 }}>
            {open ? t('outreach.hide_original') : t('outreach.show_original')}
          </button>
        )}
        <a href={gmail} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--text-secondary)' }}>{t('outreach.open_gmail')}</a>
      </div>
      {open && (
        <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13, background: 'var(--bg-input)', padding: 10, borderRadius: 'var(--radius-sm)', marginTop: 6 }}>
          {item.contact.reply_content}
        </pre>
      )}
    </div>
  );
}

function CountryTag({ country, t }) {
  if (!country) return null;
  return <span className="badge badge-gray" style={{ whiteSpace: 'nowrap' }}>{t(`outreach.country_${marketOf(country) || 'other'}`)}</span>;
}

function fmtTime(v) {
  if (!v) return '-';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function TierBadge({ item }) {
  return <span className={`badge ${TIER_BADGE[item.priority] || 'badge-gray'}`} style={{ whiteSpace: 'nowrap' }}>{item.advanced_from ? 'P3 → P1' : item.priority} · {item.priority_score}</span>;
}

function DraftCard({ item, t, onSaved }) {
  const toast = useToast();
  const [subject, setSubject] = useState(item.contact.subject || '');
  const [body, setBody] = useState(item.contact.body || '');
  const [saving, setSaving] = useState(false);
  const dirty = subject !== (item.contact.subject || '') || body !== (item.contact.body || '');
  const waHref = item.whatsapp && item.whatsapp_draft
    ? `https://wa.me/${item.whatsapp.replace(/\D/g, '')}?text=${encodeURIComponent(item.whatsapp_draft)}`
    : null;

  async function save() {
    setSaving(true);
    try {
      await api.updateOutreachDraft(item.contact.id, { subject, body });
      toast.success(t('outreach.draft_saved'));
      onSaved();
    } catch (e) {
      toast.error(e.message);
    }
    setSaving(false);
  }

  async function approve(approved) {
    setSaving(true);
    try {
      await api.reviewOutreachDraft(item.contact.id, approved);
      await onSaved();
    } catch (e) {
      toast.error(e.message);
    }
    setSaving(false);
  }

  return (
    <div className="card" style={{ marginBottom: 12, padding: 16 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
        <TierBadge item={item} />
        <CountryTag country={item.country} t={t} />
        <a href={item.channel_url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)', fontWeight: 600 }}>{item.channel_name}</a>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>→ {item.email}{item.email_source === 'manual' ? ` (${t('outreach.manual_tag')})` : ''}</span>
        {item.draft_issues.map(i => (
          <span key={i} className={`badge ${i === 'not_reviewed' ? 'badge-orange' : 'badge-red'}`}>{t(`outreach.issue_${i}`, { date: fmtTime(item.already_emailed_at) })}</span>
        ))}
        {item.draft_approved_at && <span className="badge badge-green">{t('outreach.reviewed')}</span>}
        {waHref && (
          <a href={waHref} target="_blank" rel="noopener noreferrer" style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-secondary)' }}>
            {t('outreach.whatsapp_demo')}
          </a>
        )}
      </div>
      <div className="form-group" style={{ marginBottom: 8 }}>
        <label className="form-label" htmlFor={`subj-${item.channel_id}`}>{t('outreach.subject')}</label>
        <input id={`subj-${item.channel_id}`} className="form-input" value={subject} onChange={e => setSubject(e.target.value)} />
      </div>
      <div className="form-group" style={{ marginBottom: 8 }}>
        <label className="form-label" htmlFor={`body-${item.channel_id}`}>{t('outreach.body')}</label>
        <textarea id={`body-${item.channel_id}`} className="form-input" rows={11} value={body} onChange={e => setBody(e.target.value)} style={{ fontFamily: 'inherit', lineHeight: 1.5 }} />
      </div>
      {dirty && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={save} disabled={saving}>
          {saving ? t('common.loading') : t('outreach.save_edit')}
        </button>
      )}
      {!dirty && (item.draft_approved_at || item.draft_issues.includes('not_reviewed')) && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => approve(!item.draft_approved_at)} disabled={saving}>
          {t(item.draft_approved_at ? 'outreach.review_undo' : 'outreach.review_ok')}
        </button>
      )}
    </div>
  );
}

function ManualRow({ item, t, onSaved }) {
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [saving, setSaving] = useState(false);
  const hint = item.primary_channel === 'phone' ? t('outreach.hint_phone')
    : item.primary_channel === 'dm' ? t('outreach.hint_dm')
      : item.has_wa_groups ? t('outreach.hint_groups') : t('outreach.hint_none');

  async function save() {
    setSaving(true);
    try {
      const r = await api.setOutreachManualEmail(item.channel_id, email);
      toast.success(r.drafting ? t('outreach.manual_saved_drafting') : t('outreach.manual_saved'));
      setEmail('');
      onSaved();
    } catch (e) {
      toast.error(e.code === 'BAD_EMAIL' ? t('outreach.bad_email') : e.message);
    }
    setSaving(false);
  }

  return (
    <tr>
      <td><TierBadge item={item} /></td>
      <td><CountryTag country={item.country} t={t} /></td>
      <td>
        <a href={item.channel_url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)' }}>{item.channel_name}</a>
        {item.typo_email
          ? <div style={{ fontSize: 11 }}><span className="badge badge-orange">{t('outreach.typo_email')}</span> {item.typo_email}</div>
          : item.generic_email
          ? <div style={{ fontSize: 11 }}><span className="badge badge-orange">{t('outreach.generic_email')}</span> {item.generic_email}</div>
          : <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{hint}</div>}
      </td>
      <td>
        <a href={`${item.channel_url}/about`} target="_blank" rel="noopener noreferrer" className="btn btn-secondary btn-sm" style={{ whiteSpace: 'nowrap' }}>
          {t('outreach.open_about')}
        </a>
      </td>
      <td style={{ minWidth: 260 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            className="form-input"
            type="email"
            aria-label={t('outreach.manual_email_label', { name: item.channel_name })}
            placeholder="name@example.com"
            value={email}
            onChange={e => setEmail(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && email) save(); }}
          />
          <button type="button" className="btn btn-secondary btn-sm" onClick={save} disabled={!email || saving}>
            {t('common.save')}
          </button>
        </div>
      </td>
    </tr>
  );
}

// Discovery → email outreach. AI drafts one email per creator; the operator
// reads the first batch once, then new drafts are scheduled automatically
// (under a daily cap). Creators with no public email are listed separately
// for a manual lookup on YouTube.
function BusinessContacts({groups,backups,load}) {
  const {lang}=useI18n();
  const tr=(zh,en)=>lang==='zh'?zh:en;
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  if (!groups.length && !backups.length) return null;
  async function perform(action) {
    setBusy(true);setError('');
    try {await action();await load();}
    catch(e){setError(e.message);}
    finally{setBusy(false);}
  }
  return <section className="card">
    <h3>{tr('商务联系人与备用邮箱','Business contacts and backup addresses')}</h3>
    {error && <p role="alert">{error}</p>}
    {groups.map(group=><details key={group.email}>
      <summary>{group.email} · {group.channels.length} {tr('个频道','channels')}</summary>
      <form onSubmit={event=>{
        event.preventDefault();
        const values=new FormData(event.currentTarget);
        perform(()=>api.confirmBusinessContact({email:group.email,channel_ids:values.getAll('channels'),note:values.get('note')}));
      }}><fieldset disabled={busy||!group.replied}>
        {group.channels.map(channel=><label key={channel.id} style={{display:'block'}}>
          <input type="checkbox" name="channels" value={channel.id} defaultChecked={channel.confirmed}/>
          {channel.name}{channel.confirmed && tr('（已确认）',' (confirmed)')}
        </label>)}
        <label>{tr('回复中确认的代理关系','Representation confirmed in the reply')} <input name="note" required maxLength={500}/></label>
        <button className="btn btn-secondary btn-sm">{tr('确认负责的频道','Confirm represented channels')}</button>
      </fieldset></form>
      {!group.replied && <p>{tr('收到回复后确认对方负责哪些频道。','Confirm represented channels after a reply arrives.')}</p>}
    </details>)}
    {backups.map(row=><div key={row.channel_id}>
      <p>{row.name} · {row.to_email} · {tr('已退信','Bounced')}</p>
      <p>{tr('备用商务邮箱','Backup business addresses')} · {row.alternatives.join(', ')}</p>
      <button disabled={busy} className="btn btn-secondary btn-sm" onClick={()=>perform(()=>api.selectBackupEmail(row.channel_id))}>
        {tr('选择可用备用邮箱并转回草稿','Select an unused backup and return to draft')}
      </button>
    </div>)}
  </section>;
}

function DeclineReviews({rows,load}) {
  const {lang}=useI18n();
  const tr=(zh,en)=>lang==='zh'?zh:en;
  const reasons={price:tr('报价','Price'),timing:tr('档期','Timing'),fit:tr('产品不匹配','Product fit'),
    uninterested:tr('无意向','Not interested'),optout:tr('要求停止联系','Stop contact'),unknown:tr('待确认','Unknown')};
  const choices={pending:tr('待复盘','Pending'),hold:tr('暂缓合作','Hold'),reopen:tr('恢复合作资格','Reopen'),
    misclassified:tr('纠正误判，恢复资格','Correct classification and reopen')};
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  if (!rows.length) return null;
  async function save(event,row) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await api.reviewDecline(row.id,{reason:form.get('reason'),decision:form.get('decision'),
        note:form.get('note'),corrected_intent:form.get('intent'),reusable:form.has('reuse'),previous:row.reviewed_at});
      await load();
    } catch(e) {setError(e.message);}
    finally {setBusy(false);}
  }
  return <section className="card">
    <h3>{tr('拒绝回信复盘','Declined replies')} · {rows.length}</h3>
    {error && <p role="alert">{error}</p>}
    {rows.map(row=><details key={row.id+(row.reviewed_at || '')}>
      <summary>{row.received_at.slice(0,10)} · {row.market} · {row.name} · {reasons[row.reason]} · {choices[row.decision]}
        {row.source==='learned' && tr('（Agent 复盘）',' (Agent review)')}</summary>
      <p>{row.summary}</p><blockquote>{row.reply_text}</blockquote>
      {row.learned_from && <p>{tr('参考人工复盘','Human precedent')} · {rows.find(r=>r.id===row.learned_from)?.name} · {row.learned_note}</p>}
      <form onSubmit={e=>save(e,row)}><fieldset disabled={busy}>
        <label>{tr('拒绝原因','Reason')} <select name="reason" defaultValue={row.reason}>
          {Object.entries(reasons).filter(([k])=>row.reason!=='optout'||k==='optout').map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
        <label>{tr('复盘决定','Decision')} <select name="decision" defaultValue={row.decision==='pending'?'hold':row.decision}>
          {Object.entries(choices).filter(([k])=>k!=='pending' && (row.reason!=='optout'||k==='hold')).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
        {row.reason!=='optout' && <label>{tr('纠正误判时的分类','Corrected intent if misclassified')} <select name="intent" defaultValue={row.corrected_intent || 'willing'}>
          <option value="willing">{tr('愿意合作','Willing')}</option><option value="question">{tr('有疑问','Question')}</option>
          <option value="auto_reply">{tr('自动回复','Auto reply')}</option><option value="other">{tr('其他','Other')}</option></select></label>}
        <label>{tr('判断依据','Rationale')} <input name="note" defaultValue={row.rationale || ''} required maxLength={500}/></label>
        {row.reason!=='optout' && <label><input name="reuse" type="checkbox" defaultChecked={!!row.reusable}/>{tr('将此决定用于同市场、同原因的后续回信','Apply to future replies with this reason in this market')}</label>}
        <button className="btn btn-secondary btn-sm">{tr('保存复盘','Save review')}</button>
      </fieldset></form>
    </details>)}
  </section>;
}

export default function OutreachPage() {
  const { t } = useI18n();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [enableAuto, setEnableAuto] = useState(false);
  const [summary, setSummary] = useState(null);
  const [country, setCountry] = useState(() => {
    try { return localStorage.getItem('outreach_country') || 'all'; } catch { return 'all'; }
  });
  const pollRef = useRef(null);

  function pickCountry(c) {
    setCountry(c);
    try { localStorage.setItem('outreach_country', c); } catch { /* private mode */ }
  }

  async function load() {
    try {
      const d = await api.getOutreachOverview();
      setData(d);
      setLoadError(null);
      api.getDailySummary().then(r => setSummary(r.days)).catch(() => { /* the rest of the page still works */ });
      return d;
    } catch (e) {
      setLoadError(e);
      return null;
    }
  }

  function pollWhileDrafting() {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(async () => {
      const d = await load();
      if (!d || !(d.stats.drafting > 0)) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    }, 3000);
  }

  useEffect(() => {
    load().then(d => { if (d?.stats?.drafting > 0) pollWhileDrafting(); });
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, []);

  // Everything derived from the overview, worked out once per load / country
  // switch rather than on every render (ticking a box re-rendered the page
  // and re-filtered 1,400 creators a dozen times).
  const view = useMemo(() => {
    if (!data) return null;
    const { items: allItems, settings } = data;
    const items = allItems.filter(i => inCountry(i, country));
    const drafts = items.filter(i => i.contact?.status === 'draft');
    const liveMarkets = settings.send_markets || MARKETS;
    // Only switched-on markets, best first (items arrive ranked), one batch at a time.
    // Each country sends from its own Gmail, and the batch size applies per
    // Gmail (same rule as the server's scheduler).
    const marketSenders = data.market_senders || {};
    const senderKeyOf = (i) => {
      const ms = marketSenders[marketOf(i.country)];
      return ms && ms.configured ? ms.key : null;
    };
    const sendable = drafts.filter(i => !i.draft_issues.length && liveMarkets.includes(marketOf(i.country)) && senderKeyOf(i));
    const batch = [];
    const perSender = {};
    for (const i of sendable) {
      const k = senderKeyOf(i);
      perSender[k] = (perSender[k] || 0) + 1;
      if (perSender[k] <= (settings.batch_size || 5)) batch.push(i);
    }
    // Emails still to write, in switched-on markets only: a paused market's would only pile up.
    const toDraft = items.filter(i => !i.creator_hold && i.email && !i.contact && i.draft_status !== 'pending' && liveMarkets.includes(marketOf(i.country)));
    const hasMarket = new Set(allItems.map(i => marketOf(i.country)));
    const here = country === 'all' ? MARKETS : [country];
    return {
      items,
      stats: statsFor(items),
      countryCounts: Object.fromEntries(COUNTRY_TABS.map(c => [c, c === 'all' ? allItems.length : allItems.filter(i => inCountry(i, c)).length])),
      drafts,
      liveMarkets,
      marketSenders,
      sendable,
      batch,
      toDraft,
      pausedHere: here.filter(m => !liveMarkets.includes(m) && hasMarket.has(m)),
      // Countries with creators but no Gmail of their own: their drafts wait.
      noSenderHere: here.filter(m => !marketSenders[m]?.key && hasMarket.has(m)),
      anySender: MARKETS.some(m => marketSenders[m]?.configured),
      manual: items.filter(i => !i.email && i.contacts_checked),
      sentLog: items.filter(i => i.contact && i.contact.status !== 'draft'),
      replied: items
        .filter(i => i.contact?.status === 'replied')
        .sort((a, b) => String(b.contact.reply_at || '').localeCompare(String(a.contact.reply_at || ''))),
      draftErrors: items.filter(i => i.draft_status === 'error').length,
    };
  }, [data, country]);

  // Long lists are drawn a page at a time (see ShowMore).
  const draftPage = useShown(view?.drafts || NONE, 10, country);
  const manualPage = useShown(view?.manual || NONE, 30, country);
  const repliedPage = useShown(view?.replied || NONE, 20, country);
  const sentPage = useShown(view?.sentLog || NONE, 50, country);

  if (loadError && !data) {
    return <div className="page-container"><p style={{ color: 'var(--danger)' }}>{loadError.message}</p></div>;
  }
  if (!data) return <div className="page-container"><p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p></div>;

  const { settings } = data;
  const job = data.items.length ? true : null;
  const {
    items, stats, countryCounts, drafts, liveMarkets, marketSenders, sendable, batch, toDraft,
    pausedHere, noSenderHere, anySender, manual, sentLog, replied, draftErrors,
  } = view;
  const drafting = data.stats.drafting > 0;
  // Countries in this batch that still wait for a person each time.
  const manualMarkets = MARKETS.filter(m => !settings.auto_send_by_market?.[m] && batch.some(i => marketOf(i.country) === m));
  // A draft a person reviewed is never rewritten by the model.
  const rewritable = drafts.filter(i => !i.draft_approved_at);

  async function generate() {
    setBusy(true);
    try {
      const r = await api.generateOutreachDrafts({ channel_ids: toDraft.map(i => i.channel_id) });
      toast.info(t('outreach.drafting_started', { count: r.queued }));
      await load();
      pollWhileDrafting();
    } catch (e) {
      toast.error(e.message);
    }
    setBusy(false);
  }

  async function sendBatch() {
    setBusy(true);
    try {
      const r = await api.sendOutreach(batch.map(i => i.contact.id), enableAuto);
      toast.success(t('outreach.scheduled_toast', { count: r.scheduled, first: fmtTime(r.first_at), last: fmtTime(r.last_at) }));
      if (r.skipped_duplicates) toast.info(t('outreach.skipped_duplicates', { count: r.skipped_duplicates }));
      await load();
    } catch (e) {
      toast.error(e.code === 'NO_SENDER' ? t('outreach.no_sender_title') : e.message);
    }
    setBusy(false);
  }

  // Rewrite the unsent drafts on screen with the current settings (e.g.
  // after adding our WhatsApp / Telegram).
  async function rewriteDrafts() {
    setBusy(true);
    try {
      const r = await api.generateOutreachDrafts({ regenerate: true, channel_ids: rewritable.map(i => i.channel_id) });
      toast.info(t('outreach.drafting_started', { count: r.queued }));
      await load();
      pollWhileDrafting();
    } catch (e) {
      toast.error(e.message);
    }
    setBusy(false);
  }

  async function checkReplies() {
    setBusy(true);
    try {
      const r = await api.syncOutreachReplies();
      if (r.errors?.length) toast.error(r.errors[0]);
      else toast.success(t('outreach.replies_synced', { replies: r.replies, bounces: r.bounces, sent: r.confirmed_sent ?? 0 }));
      await load();
    } catch (e) {
      toast.error(e.message);
    }
    setBusy(false);
  }

  async function setMarketLive(m, live) {
    const next = live ? [...new Set([...liveMarkets, m])] : liveMarkets.filter(x => x !== m);
    await saveSettings({ send_markets: next });
  }

  async function saveSettings(patch) {
    try {
      const s = await api.saveOutreachSettings(patch);
      setData(d => ({ ...d, settings: s }));
      toast.success(t('outreach.settings_saved'));
    } catch (e) {
      toast.error(e.message);
    }
  }

  // Sending what is ready comes first; writing more never hides it (the
  // daily run keeps finding creators whose emails are still to be written).
  const primary = (
    <>
      {batch.length > 0 && (
        <button className="btn btn-primary" onClick={sendBatch} disabled={busy}>
          {t(settings.first_batch_sent ? 'outreach.send_btn' : 'outreach.send_first_btn', { count: batch.length })}
        </button>
      )}
      {toDraft.length > 0 && !drafting && (
        <button className={`btn ${batch.length ? 'btn-secondary' : 'btn-primary'}`} onClick={generate} disabled={busy || !job}>
          {t('outreach.generate_btn', { count: toDraft.length })}
        </button>
      )}
    </>
  );

  return (
    <div className="page-container fade-in">
      <div className="page-header">
        <h2>{t('outreach.title')}</h2>
        <p>{t('outreach.subtitle')}</p>
      </div>

      <div className="card" style={{ marginBottom: 16, padding: '12px 16px', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', borderColor: anySender ? undefined : 'var(--warning)' }}>
        <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          {t('outreach.sender_line_per_gmail', { cap: settings.daily_cap })}
          {' · '}
          {autoSendText(settings, t)}
          <span style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
            {MARKETS.map(m => {
              const ms = marketSenders[m];
              return (
                <span key={m} style={{ marginRight: 12, color: !ms?.configured ? 'var(--warning)' : undefined }}>
                  {t(`outreach.country_${m}`)} → {ms?.from || t('outreach.by_market_none')}
                </span>
              );
            })}
          </span>
        </span>
        <Link to="/settings" className="btn btn-secondary btn-sm" style={{ marginLeft: 'auto', textDecoration: 'none' }}>{t('outreach.open_settings')}</Link>
      </div>

      <AutoPausedNotice settings={settings} t={t} />
      <NeedsCheck items={data.items.filter(i => i.contact?.status === 'needs_check')} t={t} onChanged={load}
        sync={checkReplies} syncing={busy} />
      <ReplySyncNotice sync={data.reply_sync} t={t} />
      <DeclineReviews rows={(data.decline_reviews || []).filter(r=>country==='all'||r.market===country)} load={load}/>
      {data.contact_preferences && <ContactPreferences data={data.contact_preferences} channels={data.items} load={load}/>}
      <BusinessContacts groups={data.business_contacts || []} backups={data.backup_contacts || []} load={load}/>

      {!job ? (
        <div className="card"><p style={{ margin: 0, color: 'var(--text-muted)' }}>{t('outreach.no_job')}</p></div>
      ) : (
        <>
          <div role="tablist" aria-label={t('outreach.country_tabs')} className="seg-tabs" style={{ marginBottom: 12 }}>
            {COUNTRY_TABS.filter(c => c === 'all' || countryCounts[c] > 0).map(c => (
              <button
                key={c}
                type="button"
                role="tab"
                className="seg-tab"
                aria-selected={country === c}
                onClick={() => pickCountry(c)}
              >
                {t(`outreach.country_${c}`)} <span className="num" style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{countryCounts[c]}</span>
              </button>
            ))}
          </div>
          {(country === 'all' ? pausedHere.length > 0 : true) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '0 0 12px', fontSize: 13 }}>
              {country === 'all' ? (
                <span style={{ color: 'var(--text-secondary)' }}>
                  {t('outreach.markets_live', { list: MARKETS.filter(m => liveMarkets.includes(m)).map(m => t(`outreach.country_${m}`)).join('、') || '-' })}
                  {' · '}
                  <span style={{ color: 'var(--warning)' }}>{t('outreach.markets_paused', { list: pausedHere.map(m => t(`outreach.country_${m}`)).join('、') })}</span>
                </span>
              ) : liveMarkets.includes(country) ? (
                <>
                  <span className="badge badge-green">{t('outreach.market_live_badge')}</span>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setMarketLive(country, false)}>
                    {t('outreach.market_pause', { market: t(`outreach.country_${country}`) })}
                  </button>
                </>
              ) : (
                <>
                  <span className="badge badge-orange">{t('outreach.market_paused_badge')}</span>
                  <span style={{ color: 'var(--text-secondary)' }}>{t('outreach.market_paused_note')}</span>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setMarketLive(country, true)}>
                    {t('outreach.market_resume', { market: t(`outreach.country_${country}`) })}
                  </button>
                </>
              )}
            </div>
          )}
          {noSenderHere.length > 0 && (
            <p style={{ fontSize: 13, color: 'var(--warning)', margin: '0 0 12px' }}>
              {t('outreach.market_no_sender', { market: noSenderHere.map(m => t(`outreach.country_${m}`)).join('、') })}
              {' '}
              <Link to="/settings">{t('outreach.open_settings')}</Link>
            </p>
          )}
          {country === 'IN' && !settings.brief.payout_in && (
            <p style={{ fontSize: 12, color: 'var(--warning)', margin: '0 0 12px' }}>{t('outreach.payout_in_hint')}</p>
          )}
          <div className="card" style={{ marginBottom: 16 }}>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 12 }}>
              {['with_email', 'need_manual', 'drafts', 'scheduled', 'sent', 'replied', 'failed'].map(k => (
                <div key={k} style={{ background: 'var(--bg-card-hover)', borderRadius: 'var(--radius-sm)', padding: '8px 14px', minWidth: 96 }}>
                  <div style={{ fontSize: 22, fontWeight: 600, color: k === 'failed' && stats[k] ? 'var(--danger)' : undefined }}>{stats[k] || 0}</div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t(`outreach.stat_${k}`)}</div>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              {primary}
              {drafting && <span style={{ fontSize: 13, color: 'var(--info)' }}>{t('outreach.drafting', { count: stats.drafting })}</span>}
              {batch.length > 0 && sendable.length > batch.length && (
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t('outreach.batch_rest', { rest: sendable.length - batch.length })}</span>
              )}
              {manualMarkets.length > 0 && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
                  <input type="checkbox" checked={enableAuto} onChange={e => setEnableAuto(e.target.checked)} />
                  {t('outreach.enable_auto', { list: manualMarkets.map(m => t(`outreach.country_${m}`)).join('、') })}
                </label>
              )}
              {stats.unchecked > 0 && (
                <span style={{ fontSize: 12, color: 'var(--warning)' }}>{t('outreach.unchecked_hint', { count: stats.unchecked })}</span>
              )}
            </div>
            {batch.length > 0 && batch.length <= 3 && (
              <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '8px 0 0' }}>
                {t('outreach.next_up', { list: batch.map(i => `${i.channel_name} → ${i.contact.to_email}`).join('; ') })}
              </p>
            )}
            {!settings.first_batch_sent && drafts.length > 0 && (
              <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>{t('outreach.first_batch_hint')}</p>
            )}
          </div>

          <DailySummary days={summary} t={t} />

          <Funnel items={items} t={t} />

          {drafts.length > 0 && (
            <section style={{ marginBottom: 24 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
                <h3 className="section-title" style={{ margin: 0 }}>{t('outreach.drafts_title', { count: drafts.length })}</h3>
                <button type="button" className="btn btn-secondary btn-sm" style={{ marginLeft: 'auto' }} disabled={busy || drafting || !rewritable.length} onClick={rewriteDrafts}>
                  {t('outreach.rewrite_drafts', { count: rewritable.length })}
                </button>
              </div>
              {!settings.brief.contact_whatsapp && !settings.brief.contact_telegram && (
                <p style={{ fontSize: 12, color: 'var(--warning)', margin: '0 0 12px' }}>{t('outreach.no_chat_contact_hint')}</p>
              )}
              {draftPage.shown.map(i => <DraftCard key={i.channel_id} item={i} t={t} onSaved={load} />)}
              <ShowMore page={draftPage} t={t} style={{ padding: '0 0 12px' }} />
            </section>
          )}

          {manual.length > 0 && (
            <section className="card" style={{ marginBottom: 24 }}>
              <h3 className="section-title">{t('outreach.manual_title', { count: manual.length })}</h3>
              <p className="section-hint">{t('outreach.manual_why')}</p>
              <div className="table-container">
                <table>
                  <thead>
                    <tr>
                      <th>{t('outreach.col_priority')}</th>
                      <th>{t('outreach.col_country')}</th>
                      <th>{t('outreach.col_channel')}</th>
                      <th>{t('outreach.col_lookup')}</th>
                      <th>{t('outreach.col_email')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {manualPage.shown.map(i => <ManualRow key={i.channel_id} item={i} t={t} onSaved={load} />)}
                  </tbody>
                </table>
              </div>
              <ShowMore page={manualPage} t={t} style={{ padding: '12px 0 0' }} />
            </section>
          )}

          {sentLog.length > 0 && (
            <section className="card" style={{ marginBottom: 24 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                <h3 className="section-title" style={{ margin: 0 }}>{t('outreach.replies_title', { count: replied.length })}</h3>
                <button type="button" className="btn btn-secondary btn-sm" style={{ marginLeft: 'auto' }} disabled={busy} onClick={checkReplies}>
                  {t('outreach.check_replies')}
                </button>
              </div>
              <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>{t('outreach.replies_hint')}</p>
              {replied.length === 0
                ? <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>{t('outreach.no_replies_yet')}</p>
                : repliedPage.shown.map(i => <ReplyCard key={i.channel_id} item={i} t={t} />)}
              <ShowMore page={repliedPage} t={t} style={{ padding: '12px 0 0' }} />
            </section>
          )}

          {sentLog.length > 0 && (
            <section className="card" style={{ marginBottom: 24 }}>
              <h3 className="section-title" style={{ marginBottom: 14 }}>{t('outreach.log_title')}</h3>
              <div className="table-container">
                <table>
                  <thead>
                    <tr>
                      <th>{t('outreach.col_priority')}</th>
                      <th>{t('outreach.col_country')}</th>
                      <th>{t('outreach.col_channel')}</th>
                      <th>{t('outreach.col_status')}</th>
                      <th>{t('outreach.col_time')}</th>
                      <th>{t('outreach.col_stage')}</th>
                      <th>{t('outreach.col_email_content')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sentPage.shown.map(i => <SentRow key={i.channel_id} item={i} t={t} onChanged={load} />)}
                  </tbody>
                </table>
              </div>
              <ShowMore page={sentPage} t={t} style={{ padding: '12px 0 0' }} />
            </section>
          )}

          {draftErrors > 0 && (
            <p style={{ fontSize: 12, color: 'var(--danger)' }}>
              {t('outreach.draft_errors', { count: draftErrors })}
            </p>
          )}
        </>
      )}

    </div>
  );
}

// Markets the bounce rule switched off, and why.
function AutoPausedNotice({ settings, t }) {
  const list = Object.entries(settings.auto_paused || {}).filter(([m]) => !(settings.send_markets || []).includes(m));
  if (!list.length) return null;
  return (
    <div role="alert" className="card" style={{ borderColor: 'var(--danger)', marginBottom: 12, fontSize: 13 }}>
      {list.map(([m, p]) => (
        <p key={m} style={{ margin: 0 }}>
          <strong style={{ color: 'var(--danger)' }}>{t('outreach.auto_paused_title', { market: t(`outreach.country_${m}`) })}</strong>{' '}
          {t('outreach.auto_paused_why', { day: p.day, count: p.count, names: p.names.join('、') })}
        </p>
      ))}
    </div>
  );
}

function NeedsCheck({ items, t, onChanged, sync, syncing }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!items.length) return null;
  async function resolve(i, sent) {
    setBusy(true);
    try {
      await api.resolveOutreachCheck(i.contact.id, sent);
      await onChanged();
    } catch (e) {
      toast.error(e.message);
    }
    setBusy(false);
  }
  return (
    <section role="alert" className="card" style={{ borderColor: 'var(--danger)', marginBottom: 12, fontSize: 13 }}>
      <strong style={{ color: 'var(--danger)' }}>{t('outreach.needs_check_title', { count: items.length })}</strong>
      <button type="button" className="btn btn-secondary btn-sm" style={{ marginLeft: 12 }} disabled={busy || syncing} onClick={sync}>
        {t('outreach.sync_sent')}
      </button>
      <p style={{ margin: '4px 0 8px', color: 'var(--text-secondary)' }}>{t('outreach.needs_check_hint')}</p>
      {items.map(i => (
        <div key={i.channel_id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '4px 0' }}>
          <span>{i.channel_name} → {i.contact.to_email} · {i.contact.subject}</span>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy || syncing} onClick={() => resolve(i, true)}>{t('outreach.needs_check_sent')}</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy || syncing} onClick={() => resolve(i, false)}>{t('outreach.needs_check_not_sent')}</button>
        </div>
      ))}
    </section>
  );
}

// The day's emails once the day's queue is empty; earlier days stay selectable.
function DailySummary({ days, t }) {
  const [picked, setPicked] = useState(null);
  const running = (days || []).find(d => d.left > 0);
  const done = (days || []).filter(d => !d.left);
  const day = done.find(d => d.day === picked) || done[0];
  if (!running && !day) return null;
  return (
    <section className="card" style={{ marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <h3 className="section-title" style={{ margin: 0 }}>{t('outreach.daily_title')}</h3>
        {done.length > 0 && (
          <select className="form-input" style={{ width: 'auto', marginLeft: 'auto' }} aria-label={t('outreach.daily_pick')} value={day.day} onChange={e => setPicked(e.target.value)}>
            {done.map(d => <option key={d.day} value={d.day}>{t('outreach.daily_option', { day: d.day, count: d.items.length })}</option>)}
          </select>
        )}
      </div>
      {running && <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 8px' }}>{t('outreach.daily_running', { sent: running.items.length, left: running.left })}</p>}
      {day && (
        <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13 }}>
          {day.items.map(i => (
            <li key={i.id} style={{ marginBottom: 8 }}>
              <a href={i.channel_url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)', fontWeight: 600 }}>{i.channel_name}</a>
              {i.status !== 'sent' && <> <span className={`badge ${STATUS_BADGE[i.status] || 'badge-gray'}`}>{t(`outreach.status_${i.status}`)}</span></>}
              <div>{i.subject}</div>
              <div style={{ color: 'var(--text-secondary)' }}>{i.opening}</div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// Reply reading: off, or an inbox more than 24 hours without a full pass.
function ReplySyncNotice({ sync, t }) {
  if (!sync) return null;
  if (!sync.enabled) {
    return <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 12px' }}>{t('outreach.reply_sync_off')}</p>;
  }
  const stale = (sync.accounts || []).filter(a => a.stale);
  if (!stale.length) return null;
  return (
    <div role="alert" className="card" style={{ borderColor: 'var(--warning)', marginBottom: 12, fontSize: 13 }}>
      <strong style={{ color: 'var(--warning)' }}>{t('outreach.reply_sync_stale', { hours: sync.stale_hours })}</strong>
      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
        {stale.map(a => (
          <li key={a.key}>
            {a.user}{a.markets?.length ? ` (${a.markets.join(', ')})` : ''}: {a.ok_at ? t('outreach.reply_sync_last_ok', { at: a.ok_at.slice(0, 16).replace('T', ' ') }) : t('outreach.reply_sync_never')}
            {a.error && <span style={{ color: 'var(--danger)' }}> · {a.error}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
