// Every creator in one list: where each one stands, filterable, exportable.
// Creators from the old work log that the agent never found are listed too.
import React, { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { useToast } from '../components/Toast';
import ErrorCard from '../components/ErrorCard';
import Modal from '../components/Modal';
import ShowMore, { useShown } from '../components/ShowMore';
import { MARKETS, TIERS, STAGES, STAGE_BADGE, marketOf, stageOf, downloadCsv } from '../utils/kolStage';

const TIER_BADGE = { P1: 'badge-green', P2: 'badge-orange', P3: 'badge-gray' };
const num = (n) => (n == null ? '-' : Number(n).toLocaleString('en-US'));

/** Agent channels with their deal attached, plus work-log deals with no channel. */
function mergeItems(overview, deals) {
  const byChannel = new Map(deals.filter(d => d.channel_id).map(d => [d.channel_id, d]));
  const found = overview.items.map(i => (byChannel.has(i.channel_id) ? { ...i, deal: byChannel.get(i.channel_id) } : i));
  const ids = new Set(found.map(i => i.channel_id));
  const orphan = deals.filter(d => !d.channel_id || !ids.has(d.channel_id)).map(d => ({
    channel_id: `deal-${d.id}`,
    channel_name: d.name,
    channel_url: /^https?:\/\//.test(d.link || '') ? d.link : null,
    country: d.market,
    priority: null,
    email: null,
    whatsapp: null,
    contacts_checked: false,
    contact: null,
    found_at: d.deal_date,
    deal: d,
    source: 'work_log',
  }));
  return [...found, ...orphan];
}

function PasteImport({ t, onClose, onDone }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [country, setCountry] = useState('');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const body = { text, default_country: country || undefined };

  async function run(fn) {
    setBusy(true);
    try { await fn(); } catch (e) { toast.error(e.message); }
    setBusy(false);
  }
  const doPreview = () => run(async () => setPreview(await api.previewKolImport(body)));
  const commit = () => run(async () => {
    const r = await api.commitKolImport(body);
    toast.success(t('creators.import_done', r));
    onDone();
    onClose();
  });

  return (
    <Modal onClose={onClose} labelledBy="paste-title" style={{ maxWidth: 680 }}>
      <div className="modal-header">
        <h3 id="paste-title">{t('kol_import.title')}</h3>
        <button type="button" className="btn-icon" aria-label={t('common.close')} title={t('common.close')} onClick={onClose}>×</button>
      </div>
      <div className="modal-body">
        <p className="section-hint">{t('kol_import.subtitle')} {t('creators.import_hint')}</p>
        <div className="form-group">
          <label className="form-label" htmlFor="paste-text">{t('kol_import.paste_label')}</label>
          <textarea id="paste-text" className="form-input" rows={8} value={text} onChange={e => { setText(e.target.value); setPreview(null); }} style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }} />
          <span className="section-hint" style={{ margin: 0 }}>{t('kol_import.paste_hint')}</span>
        </div>
        <div className="form-group">
          <label className="form-label" htmlFor="paste-country">{t('kol_import.default_country')}</label>
          <select id="paste-country" className="form-input" value={country} onChange={e => { setCountry(e.target.value); setPreview(null); }}>
            <option value="">{t('kol_import.not_set')}</option>
            {MARKETS.map(m => <option key={m} value={m}>{t(`kol_import.country_${m}`)}</option>)}
          </select>
          <span className="section-hint" style={{ margin: 0 }}>{t('kol_import.default_country_hint')}</span>
        </div>
        {preview && (
          <div className="fade-in">
            <div className="kpi-grid">
              <div className="kpi"><div className="kpi-label">{t('kol_import.sum_rows')}</div><div className="kpi-value">{preview.summary.total}</div></div>
              <div className="kpi good"><div className="kpi-label">{t('kol_import.sum_valid')}</div><div className="kpi-value">{preview.summary.valid}</div></div>
              <div className="kpi"><div className="kpi-label">{t('kol_import.sum_invalid')}</div><div className="kpi-value">{preview.summary.invalid}</div></div>
            </div>
            <p className="section-hint">{t('kol_import.mapping_hint')}</p>
            <div className="table-container" style={{ marginBottom: 8 }}>
              <table>
                <thead><tr><th>{t('kol_import.col_source')}</th><th>{t('kol_import.col_example')}</th><th>{t('kol_import.col_field')}</th></tr></thead>
                <tbody>
                  {preview.headers.map((h, i) => (
                    <tr key={i}>
                      <td>{h}</td>
                      <td style={{ color: 'var(--text-muted)', fontSize: 12 }}>{String(preview.examples[i] || '').slice(0, 40)}</td>
                      <td>{preview.mapping[i] ? t(`kol_import.field_${preview.mapping[i]}`) : <span style={{ color: 'var(--text-muted)' }}>{t('kol_import.keep_as_extra')}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.problems.length > 0 && (
              <p className="section-hint">
                {t('kol_import.problems', { count: preview.problems.length })}：
                {preview.problems.slice(0, 8).map(p => `${t('kol_import.row_n', { row: p.row })} ${[...p.errors, ...p.warnings].map(c => t(`kol_import.${p.errors.includes(c) ? 'err' : 'warn'}_${c}`)).join('、')}`).join('；')}
              </p>
            )}
          </div>
        )}
      </div>
      <div className="modal-footer">
        <button type="button" className="btn btn-secondary" onClick={onClose}>{t('common.cancel')}</button>
        {!preview
          ? <button type="button" className="btn btn-primary" disabled={busy || !text.trim()} onClick={doPreview}>{busy ? t('kol_import.previewing') : t('kol_import.preview')}</button>
          : <button type="button" className="btn btn-primary" disabled={busy || !preview.summary.valid} onClick={commit}>{busy ? t('kol_import.committing') : t('kol_import.commit', { count: preview.summary.valid })}</button>}
      </div>
    </Modal>
  );
}

export default function CreatorsPage() {
  const { t } = useI18n();
  const [items, setItems] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [q, setQ] = useState('');
  const [market, setMarket] = useState('all');
  const [tier, setTier] = useState('all');
  const [stage, setStage] = useState('all');
  const [sort, setSort] = useState('priority');
  const [pasting, setPasting] = useState(false);

  async function load() {
    try {
      const [ov, dl] = await Promise.all([api.getOutreachOverview(), api.getDeals().catch(() => ({ deals: [] }))]);
      setItems(mergeItems(ov, dl.deals || []));
      setLoadError(null);
    } catch (e) {
      setLoadError(e);
    }
  }
  useEffect(() => { load(); }, []);

  const needle = useDeferredValue(q).trim().toLowerCase();
  const rows = useMemo(() => {
    if (!items) return [];
    const list = items.filter(i => (market === 'all' || marketOf(i.country) === market)
      && (tier === 'all' || i.priority === tier)
      && (stage === 'all' || stageOf(i) === stage)
      && (!needle || `${i.channel_name} ${i.email || ''} ${i.whatsapp || ''}`.toLowerCase().includes(needle)));
    if (sort === 'subscribers') return [...list].sort((a, b) => (b.subscribers || 0) - (a.subscribers || 0));
    if (sort === 'newest') return [...list].sort((a, b) => String(b.found_at || '').localeCompare(String(a.found_at || '')));
    return list;
  }, [items, needle, market, tier, stage, sort]);
  const page = useShown(rows, 100, `${needle}|${market}|${tier}|${stage}|${sort}`);

  if (loadError && !items) return <div className="page-container"><ErrorCard error={loadError} onRetry={load} /></div>;
  if (!items) return <div className="page-container"><p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p></div>;

  const count = (fn) => items.filter(fn).length;
  const sourceKey = (i) => (i.source === 'work_log' ? 'creators.imported' : i.source === 'paste' ? 'creators.source_paste' : 'creators.source_agent');

  function exportCsv() {
    const header = ['priority', 'score', 'country', 'channel', 'channel_url', 'subscribers', 'avg_views', 'email', 'whatsapp', 'stage', 'sent_at', 'reply_at', 'contacted_at', 'cooperated_at', 'found_at', 'source', 'deal_cost', 'deal_currency', 'deal_users', 'estimated'];
    const body = rows.map(i => [
      i.priority || '', i.priority_score ?? '', i.country || '', i.channel_name, i.channel_url || '', i.subscribers ?? '', i.avg_views ?? '',
      i.email || '', i.whatsapp || '', t(`creators.stage_${stageOf(i)}`),
      i.contact?.sent_at || '', i.contact?.reply_at || '', i.contact?.contacted_at || '', i.contact?.cooperated_at || '', i.found_at || '',
      i.source || 'youtube', i.deal ? (i.deal.prepay_pkr || 0) + (i.deal.paid_pkr || 0) : '', i.deal?.currency || '', i.deal ? i.deal.users : '', i.deal?.estimated ? 'yes' : '',
    ]);
    downloadCsv(`kol-agent-creators-${new Date().toISOString().slice(0, 10)}.csv`, [header, ...body]);
  }

  const select = (id, label, value, onChange, options) => (
    <div className="form-group" style={{ margin: 0 }}>
      <label className="form-label" htmlFor={id}>{label}</label>
      <select id={id} className="form-input" value={value} onChange={e => onChange(e.target.value)}>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </div>
  );

  return (
    <div className="page-container fade-in">
      <div className="page-header" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <h2>{t('creators.title')}</h2>
          <p>{t('creators.subtitle')}</p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={() => setPasting(true)}>{t('creators.import_btn')}</button>
        <button type="button" className="btn btn-secondary" onClick={exportCsv} disabled={!rows.length}>{t('creators.export', { count: rows.length })}</button>
      </div>

      <div className="kpi-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))' }}>
        <div className="kpi hero"><div className="kpi-label">{t('creators.card_total')}</div><div className="kpi-value">{num(items.length)}</div></div>
        {TIERS.map(p => <div key={p} className="kpi"><div className="kpi-label">{p}</div><div className="kpi-value">{num(count(i => i.priority === p))}</div></div>)}
        <div className="kpi"><div className="kpi-label">{t('creators.card_with_email')}</div><div className="kpi-value">{num(count(i => i.email))}</div></div>
        <div className="kpi"><div className="kpi-label">{t('creators.card_with_whatsapp')}</div><div className="kpi-value">{num(count(i => i.whatsapp))}</div></div>
        <div className="kpi highlight"><div className="kpi-label">{t('creators.card_in_talks')}</div><div className="kpi-value">{num(count(i => ['contacted', 'cooperated'].includes(stageOf(i))))}</div></div>
        <div className="kpi"><div className="kpi-label">{t('creators.card_imported')}</div><div className="kpi-value">{num(count(i => i.source === 'work_log'))}</div></div>
      </div>

      <div className="card" style={{ marginBottom: 16, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, alignItems: 'end' }}>
        <div className="form-group" style={{ margin: 0, gridColumn: 'span 2' }}>
          <label className="form-label" htmlFor="c-q">{t('creators.search')}</label>
          <input id="c-q" className="form-input" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        {select('c-market', t('creators.market'), market, setMarket, [['all', t('creators.all')], ...MARKETS.map(m => [m, t(`outreach.country_${m}`)])])}
        {select('c-tier', t('creators.tier'), tier, setTier, [['all', t('creators.all')], ...TIERS.map(p => [p, p])])}
        {select('c-stage', t('creators.stage'), stage, setStage, [['all', t('creators.all')], ...STAGES.map(s => [s, t(`creators.stage_${s}`)])])}
        {select('c-sort', t('creators.sort'), sort, setSort, ['priority', 'subscribers', 'newest'].map(s => [s, t(`creators.sort_${s}`)]))}
      </div>

      {!items.length ? (
        <div className="card">
          <p style={{ marginTop: 0 }}>{t('creators.empty')}</p>
          <Link to="/agent" className="btn btn-primary">{t('creators.go_agent')}</Link>
        </div>
      ) : !rows.length ? <div className="card"><p style={{ margin: 0 }}>{t('creators.no_match')}</p></div> : (
        <div className="table-container">
          <table>
            <thead>
              <tr>
                <th>{t('creators.col_priority')}</th>
                <th>{t('creators.col_channel')}</th>
                <th>{t('creators.col_country')}</th>
                <th className="num">{t('creators.col_subscribers')}</th>
                <th>{t('creators.col_contact')}</th>
                <th>{t('creators.col_stage')}</th>
                <th>{t('creators.col_source')}</th>
                <th>{t('creators.col_found')}</th>
              </tr>
            </thead>
            <tbody>
              {page.shown.map(i => {
                const st = stageOf(i);
                return (
                  <tr key={i.channel_id}>
                    <td>{i.priority ? <span className={`badge ${TIER_BADGE[i.priority]}`}>{i.priority}</span> : '-'}</td>
                    <td>{i.channel_url ? <a href={i.channel_url} target="_blank" rel="noreferrer">{i.channel_name}</a> : i.channel_name}</td>
                    <td>{i.country || '-'}</td>
                    <td className="num">{num(i.subscribers)}</td>
                    <td style={{ fontSize: 13 }}>
                      {i.email && <div>{i.email}</div>}
                      {i.whatsapp && <div>WhatsApp {i.whatsapp}</div>}
                      {!i.email && !i.whatsapp && <span style={{ color: 'var(--text-muted)' }}>-</span>}
                    </td>
                    <td><span className={`badge ${STAGE_BADGE[st]}`}>{t(`creators.stage_${st}`)}</span></td>
                    <td style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{t(sourceKey(i))}</td>
                    <td className="num" style={{ fontSize: 12 }}>{String(i.found_at || '').slice(0, 10)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <ShowMore page={page} t={t} />
        </div>
      )}
      {pasting && <PasteImport t={t} onClose={() => setPasting(false)} onDone={load} />}
    </div>
  );
}
