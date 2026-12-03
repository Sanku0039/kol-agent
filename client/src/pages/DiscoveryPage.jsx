// Discovery: try keywords by hand for the three markets, then let the AI
// score what came back. The Agent runs the same search on its own.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { useToast } from '../components/Toast';
import ErrorCard from '../components/ErrorCard';
import ShowMore, { useShown } from '../components/ShowMore';

const MARKETS = ['PK', 'IN', 'BD'];
const TIER_BADGE = { P1: 'badge-green', P2: 'badge-orange', P3: 'badge-gray' };
const STATUS_BADGE = { running: 'badge-orange', complete: 'badge-green', partial: 'badge-orange', error: 'badge-red' };
const num = (n) => (n == null ? '-' : Number(n).toLocaleString('en-US'));
const usd = (n) => `$${Number(n || 0).toFixed(n >= 0.1 ? 2 : 4)}`;

function ContactCell({ r, t }) {
  const c = r.contacts;
  if (!c) return <span style={{ color: 'var(--text-muted)' }}>{t('discovery.contact_unchecked')}</span>;
  const p = c.primary || {};
  if (p.channel === 'email') return <span>{p.value}</span>;
  if (p.channel === 'whatsapp') return <span>WhatsApp {p.value}</span>;
  if (p.channel === 'phone') return <span>{p.value} <span className="badge badge-gray">{t('discovery.contact_phone_unconfirmed')}</span></span>;
  if (p.channel === 'dm') return <span>{t('discovery.contact_dm')} {p.value}</span>;
  if (c.whatsapp_groups?.length) return <span style={{ color: 'var(--text-muted)' }}>{t('discovery.contact_groups_only')}</span>;
  return <a href={`${r.channel_url}/about`} target="_blank" rel="noreferrer">{t('discovery.contact_none')}</a>;
}

function ResultRow({ r, t, showZh }) {
  const [open, setOpen] = useState(false);
  const zh = showZh && r.evidence_zh;
  const titles = zh ? r.evidence_zh.titles : r.recent_titles;
  return (
    <>
      <tr>
        <td>
          <span className={`badge ${TIER_BADGE[r.priority]}`}>{r.priority}</span>
          {r.priority_source === 'rule' && <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>{t('discovery.priority_rule_only')}</div>}
        </td>
        <td style={{ minWidth: 200 }}>
          <a href={r.channel_url} target="_blank" rel="noreferrer" style={{ fontWeight: 600 }}>{r.channel_name}</a>{' '}
          <span className={`badge ${r.was_new ? 'badge-blue' : 'badge-gray'}`}>{r.was_new ? t('discovery.new') : t('discovery.seen')}</span>
          {r.found_by && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{r.found_by}</div>}
        </td>
        <td>{r.country || '-'}</td>
        <td className="num">{num(r.subscribers)}</td>
        <td className="num">{num(r.avg_views)}</td>
        <td style={{ minWidth: 220, fontSize: 13 }}>
          {r.llm_status === 'done' && (
            <>
              <strong className="num">{Math.round(r.llm_score)}</strong>{' '}
              <span style={{ color: 'var(--text-secondary)' }}>{(r.llm_reasons || []).join('；')}</span>
              {r.llm_risks?.length > 0 && <div style={{ color: 'var(--danger)' }}>{t('discovery.ai_risks')}：{r.llm_risks.join('；')}</div>}
              {r.llm_pitch && <div style={{ color: 'var(--text-muted)' }}>{t('discovery.ai_pitch')}：{r.llm_pitch}</div>}
            </>
          )}
          {r.llm_status === 'pending' && <span className="badge badge-orange">{t('discovery.ai_pending')}</span>}
          {r.llm_status === 'error' && <span className="badge badge-red" title={r.llm_error || ''}>{t('discovery.ai_error')}</span>}
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
            {t('discovery.prescore', { score: r.relevance_score ?? '-' })}
            {(r.fit_flags || []).includes('brand_safety') && <> · <span style={{ color: 'var(--danger)' }}>{t('discovery.flag_brand_safety')}</span></>}
            {(r.fit_flags || []).includes('low_views') && <> · {t('discovery.flag_low_views')}</>}
          </div>
        </td>
        <td style={{ fontSize: 13 }}><ContactCell r={r} t={t} /></td>
        <td>
          <button type="button" className="btn btn-secondary btn-sm" aria-expanded={open} onClick={() => setOpen(o => !o)}>
            {t('discovery.col_evidence')}
          </button>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={8} style={{ background: 'var(--bg-sunken)', fontSize: 13 }}>
            <p style={{ margin: '0 0 6px', whiteSpace: 'pre-line' }}>{(zh ? r.evidence_zh.description : r.description) || '-'}</p>
            {titles?.length
              ? <ol style={{ margin: 0, paddingLeft: 20 }}>{titles.map((x, i) => <li key={i}>{x}</li>)}</ol>
              : <span style={{ color: 'var(--text-muted)' }}>{t('discovery.no_titles')}</span>}
            {r.evidence_zh_status === 'error' && showZh && <p style={{ color: 'var(--warning)', margin: '6px 0 0' }}>{t('discovery.translate_failed')}</p>}
          </td>
        </tr>
      )}
    </>
  );
}

export default function DiscoveryPage() {
  const { t } = useI18n();
  const toast = useToast();
  const [presets, setPresets] = useState(null);
  const [searches, setSearches] = useState([]);
  const [loadError, setLoadError] = useState(null);
  const [form, setForm] = useState({ keywords: '', markets: ['PK'], min_subscribers: 1000, strict_country: true });
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [showZh, setShowZh] = useState(false);
  const timer = useRef(null);

  async function loadLists() {
    try {
      const [p, s] = await Promise.all([api.getDiscoveryPresets(), api.getSearches()]);
      setPresets(p);
      setSearches(s.searches);
      setLoadError(null);
      if (!selected && s.searches[0]) setSelected(s.searches[0].id);
    } catch (e) {
      setLoadError(e);
    }
  }

  async function loadDetail(id = selected) {
    if (!id) return;
    try {
      const d = await api.getSearch(id);
      setDetail(d);
      const busyNow = d.search.status === 'running' || d.summary.review.pending > 0 || d.summary.review.translating > 0;
      clearTimeout(timer.current);
      if (busyNow) timer.current = setTimeout(() => loadDetail(id), 2500);
      else if (d.search.status !== 'running') loadLists();
    } catch (e) {
      toast.error(e.message);
    }
  }

  useEffect(() => { loadLists(); return () => clearTimeout(timer.current); }, []);
  useEffect(() => { setDetail(null); loadDetail(selected); }, [selected]);

  const kwList = useMemo(() => form.keywords.split(/[,\n]/).map(s => s.trim()).filter(Boolean), [form.keywords]);
  const estimate = kwList.length * Math.max(1, form.markets.length) * 101;
  const results = detail?.results || [];
  const page = useShown(results, 50, selected);

  if (loadError && !presets) return <div className="page-container"><ErrorCard error={loadError} onRetry={loadLists} /></div>;
  if (!presets) return <div className="page-container"><p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p></div>;

  const toggleMarket = (m) => setForm(f => ({ ...f, markets: f.markets.includes(m) ? f.markets.filter(x => x !== m) : [...f.markets, m] }));
  const addPreset = (m) => setForm(f => {
    const have = new Set(f.keywords.split(/[,\n]/).map(s => s.trim()).filter(Boolean));
    const add = presets.keyword_presets[m].filter(k => !have.has(k));
    return { ...f, keywords: [...have, ...add].join('\n'), markets: f.markets.includes(m) ? f.markets : [...f.markets, m] };
  });

  async function search(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api.startSearch({ ...form, keywords: kwList });
      toast.info(t('discovery.search_started'));
      setSelected(r.id);
      await loadLists();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function act(fn, okText) {
    try {
      const r = await fn();
      if (okText) toast.info(okText(r));
      await loadDetail();
    } catch (e) {
      toast.error(e.message);
    }
  }

  const sum = detail?.summary;
  const unreviewed = results.filter(r => !r.llm_status || r.llm_status === 'error').length;
  const noContacts = results.filter(r => !r.contacts).length;
  const quota = presets.quota;

  return (
    <div className="page-container fade-in">
      <div className="page-header">
        <h2>{t('discovery.title')}</h2>
        <p>{t('discovery.subtitle')}</p>
      </div>

      <form className="card" style={{ marginBottom: 16 }} onSubmit={search}>
        <fieldset style={{ border: 'none', padding: 0, margin: '0 0 12px' }}>
          <legend className="form-label" style={{ marginBottom: 6 }}>{t('discovery.markets_label')}</legend>
          <div className="chip-row">
            {MARKETS.map(m => (
              <label key={m} className="chip" style={{ cursor: 'pointer' }}>
                <input type="checkbox" checked={form.markets.includes(m)} onChange={() => toggleMarket(m)} />
                {t(`discovery.market_${m}`)}
              </label>
            ))}
          </div>
          <p className="section-hint" style={{ margin: '6px 0 0' }}>{t('discovery.markets_hint')}</p>
        </fieldset>

        <div className="form-group">
          <label className="form-label" htmlFor="kw">{t('discovery.keywords')}</label>
          <textarea id="kw" className="form-input" rows={4} value={form.keywords} onChange={e => setForm(f => ({ ...f, keywords: e.target.value }))} />
          <span className="section-hint" style={{ margin: 0 }}>{t('discovery.keywords_hint')}</span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {MARKETS.map(m => (
              <button key={m} type="button" className="btn btn-secondary btn-sm" onClick={() => addPreset(m)}>
                {t('discovery.preset_add', { market: t(`discovery.market_${m}`) })}
              </button>
            ))}
          </div>
        </div>

        <div className="form-row" style={{ alignItems: 'end' }}>
          <div className="form-group">
            <label className="form-label" htmlFor="min-subs">{t('discovery.min_subs')}</label>
            <input id="min-subs" className="form-input" type="number" min="0" value={form.min_subscribers} onChange={e => setForm(f => ({ ...f, min_subscribers: e.target.value }))} />
          </div>
          <label className="form-group" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <input type="checkbox" checked={form.strict_country} onChange={e => setForm(f => ({ ...f, strict_country: e.target.checked }))} />
            {t('discovery.strict_country')}
          </label>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <button type="submit" className="btn btn-primary" disabled={busy || !kwList.length || !form.markets.length || !presets.youtube}>
            {busy ? t('discovery.searching') : t('discovery.search_btn')}
          </button>
          <span className="num" style={{ fontSize: 13, color: estimate > quota.remaining ? 'var(--danger)' : 'var(--text-secondary)' }}>
            {t('discovery.quota_estimate', { units: estimate.toLocaleString('en-US') })} · {t('discovery.quota_left', { left: quota.remaining.toLocaleString('en-US'), limit: quota.dailyLimit.toLocaleString('en-US') })}
          </span>
        </div>
      </form>

      <section className="card" style={{ marginBottom: 16 }}>
        <h3 className="section-title">{t('discovery.history')}</h3>
        {!searches.length ? <p className="section-hint">{t('discovery.history_empty')}</p> : (
          <div role="tablist" aria-label={t('discovery.history')} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {searches.slice(0, 8).map(s => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={s.id === selected}
                className="btn btn-secondary"
                style={{ justifyContent: 'flex-start', whiteSpace: 'normal', textAlign: 'left', borderColor: s.id === selected ? 'var(--accent)' : undefined }}
                onClick={() => setSelected(s.id)}
              >
                <span className={`badge ${STATUS_BADGE[s.status] || 'badge-gray'}`}>{t(`discovery.status_${s.status}`)}</span>
                <span className="badge badge-gray">{t(`discovery.source_${s.source}`)}</span>
                <span style={{ fontWeight: 500 }}>{(s.markets || []).join(' · ')} · {(s.keywords || []).slice(0, 3).join(', ')}{s.keywords?.length > 3 ? '…' : ''}</span>
                <span className="num" style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-muted)' }}>{String(s.created_at).slice(0, 16).replace('T', ' ')}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {!selected ? null : !detail ? <p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p> : (
        <section className="card fade-in">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
            <h3 className="section-title" style={{ margin: 0 }}>{t('discovery.summary_title')}</h3>
            <span className="num" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              {t('discovery.result_line', { found: detail.search.found, new: detail.search.new_channels, dropped: detail.search.dropped_outside_market, quota: detail.search.quota_used })}
            </span>
          </div>
          {detail.search.error && <p style={{ color: 'var(--warning)', fontSize: 13, margin: '0 0 8px' }}>{detail.search.error}</p>}

          <div className="kpi-grid">
            {['P1', 'P2', 'P3'].map(p => (
              <div key={p} className={`kpi ${p === 'P1' ? 'hero' : ''}`}>
                <div className="kpi-label">{t(`discovery.summary_tier_${p}`)}</div>
                <div className="kpi-value">{sum.priorities[p]}</div>
              </div>
            ))}
            <div className="kpi">
              <div className="kpi-label">{t('discovery.col_ai')}</div>
              <div className="kpi-value">{sum.review.reviewed}</div>
              <div className="kpi-sub">{t('discovery.summary_cost', { cost: usd(sum.review.cost_usd), tokens: (sum.review.input_tokens + sum.review.output_tokens).toLocaleString('en-US') })}</div>
            </div>
          </div>
          <p className="section-hint">{t('discovery.summary_hint')}</p>
          {sum.priorities.unreviewed > 0 && <p className="section-hint">{t('discovery.summary_unreviewed', { count: sum.priorities.unreviewed })}</p>}
          <p className="section-hint">
            {t('discovery.summary_contacts', sum.contacts)}
            {sum.contacts.unchecked > 0 && <> · {t('discovery.summary_contacts_unchecked', { count: sum.contacts.unchecked })}</>}
          </p>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            <button type="button" className="btn btn-primary" title={t('discovery.review_btn_title')} disabled={!unreviewed || sum.review.pending > 0 || !presets.llm}
              onClick={() => act(() => api.reviewSearch(selected), (r) => (r.queued ? t('discovery.review_queued', { count: r.queued }) : t('discovery.review_nothing')))}>
              {sum.review.pending > 0 ? t('discovery.reviewing') : t('discovery.review_btn', { count: unreviewed })}
            </button>
            <button type="button" className="btn btn-secondary" disabled={!noContacts}
              onClick={() => act(() => api.findContacts(results.filter(r => !r.contacts).map(r => r.id)), (r) => t('discovery.contacts_found', r))}>
              {t('discovery.find_contacts_btn', { count: noContacts })}
            </button>
            <button type="button" className="btn btn-secondary" disabled={sum.review.translating > 0 || !presets.llm}
              onClick={() => { setShowZh(true); act(() => api.translateSearch(selected)); }}>
              {sum.review.translating > 0 ? t('discovery.translating') : t('discovery.translate_btn')}
            </button>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              <input type="checkbox" checked={showZh} onChange={e => setShowZh(e.target.checked)} />
              {t('discovery.show_evidence')}
            </label>
            <Link to="/outreach" className="btn btn-secondary" style={{ marginLeft: 'auto' }}>{t('discovery.open_outreach')}</Link>
          </div>

          {!results.length ? <p className="section-hint">{detail.search.status === 'running' ? t('discovery.searching') : t('discovery.results_empty')}</p> : (
            <>
              <div className="table-container">
                <table>
                  <thead>
                    <tr>
                      <th>{t('discovery.col_priority')}</th>
                      <th>{t('discovery.col_channel')}</th>
                      <th>{t('discovery.col_country')}</th>
                      <th className="num">{t('discovery.col_subs')}</th>
                      <th className="num">{t('discovery.col_avg_views')}</th>
                      <th>{t('discovery.col_ai')}</th>
                      <th>{t('discovery.col_contact')}</th>
                      <th><span className="sr-only">{t('discovery.col_evidence')}</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.shown.map(r => <ResultRow key={r.id} r={r} t={t} showZh={showZh} />)}
                  </tbody>
                </table>
              </div>
              <ShowMore page={page} t={t} />
            </>
          )}
        </section>
      )}
    </div>
  );
}
