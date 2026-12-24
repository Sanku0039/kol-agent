import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { useToast } from './Toast';
import ErrorCard from './ErrorCard';
import DealForm, { dealErrorText } from './DealForm';
import { outcomeOf, summarize, byPriority, fmtPkr, fmtCny, fmtMoneyCur } from '../utils/dealStats';

const OUTCOME_BADGE = { profitable: 'badge-green', unprofitable: 'badge-red', no_users: 'badge-gray', pending: 'badge-orange' };
const SORTS = ['per_user', 'cost', 'users', 'date'];
const WEEKS = 4; // a cooperation runs four weekly settlements

// The file as base64, for the JSON API.
function readBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

// Inside an opened deal: fix the APP ID or the prepay; a deal entered by
// hand can also be deleted.
function DealEdit({ deal, t, onChanged }) {
  const toast = useToast();
  const [appId, setAppId] = useState(deal.app_id || '');
  const [prepay, setPrepay] = useState(deal.prepay_pkr ?? '');
  const [busy, setBusy] = useState(false);
  const dirty = appId !== (deal.app_id || '') || String(prepay) !== String(deal.prepay_pkr ?? '');
  async function save() {
    setBusy(true);
    try {
      await api.updateDeal(deal.id, { app_id: appId, prepay });
      toast.success(t('deals.edit_saved'));
      await onChanged();
    } catch (e) {
      toast.error(dealErrorText(e, t));
    }
    setBusy(false);
  }
  async function remove() {
    if (!window.confirm(t('deals.delete_confirm', { name: deal.name }))) return;
    try {
      await api.deleteDeal(deal.id);
      await onChanged();
    } catch (e) {
      toast.error(dealErrorText(e, t));
    }
  }
  const id = (f) => `deal-edit-${f}-${deal.id}`;
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap', marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
      <div className="form-group" style={{ margin: 0 }}>
        <label className="form-label" htmlFor={id('app')}>{t('deals.form_app_id')}</label>
        <input id={id('app')} className="form-input num" value={appId} onChange={e => setAppId(e.target.value)} style={{ width: 150 }} />
      </div>
      <div className="form-group" style={{ margin: 0 }}>
        <label className="form-label" htmlFor={id('prepay')}>{t('deals.form_prepay', { currency: deal.currency || 'PKR' })}</label>
        <input id={id('prepay')} className="form-input num" type="number" min="0" step="any" value={prepay} onChange={e => setPrepay(e.target.value)} style={{ width: 150 }} />
      </div>
      <button type="button" className="btn btn-secondary btn-sm" disabled={!dirty || busy} onClick={save}>{t('deals.edit_save')}</button>
      {deal.import_id === 'manual' && (
        <button type="button" className="btn btn-danger btn-sm" onClick={remove}>{t('deals.delete_deal')}</button>
      )}
    </div>
  );
}

// Cost per user as horizontal bars on one scale, with the fixed pay-off line
// drawn across them: everything left of the saffron line earns money.
function PayoffBars({ rows, target, t }) {
  const max = Math.max(target * 1.5, ...rows.map(r => r.value || 0)) * 1.08;
  const at = (v) => `${Math.min(100, (v / max) * 100)}%`;
  return (
    <div className="payoff" role="list" aria-label={t('deals.payoff_title')}>
      <div className="payoff-row payoff-head" aria-hidden="true">
        <span />
        <div style={{ position: 'relative', height: 16 }}>
          <span className="payoff-tag" style={{ left: at(target) }}>{t('deals.payoff_line', { target })}</span>
        </div>
        <span />
      </div>
      {rows.map(r => {
        const good = r.value != null && r.value <= target;
        return (
          <div className="payoff-row" role="listitem" key={r.key}>
            <div className="payoff-label">{r.label}<small>{t('deals.payoff_sub', { deals: r.deals, users: r.users.toLocaleString('en-US') })}</small></div>
            <div className="payoff-track">
              {r.value != null && <div className={`payoff-fill ${good ? '' : 'bad'}`} style={{ width: at(r.value) }} />}
              <div className="payoff-line" style={{ left: at(target) }} aria-hidden="true" />
            </div>
            <div className={`payoff-value ${r.value == null ? '' : good ? 'good' : 'bad'}`}>{fmtCny(r.value)}</div>
          </div>
        );
      })}
    </div>
  );
}

// What each creator deal cost and how many users it brought, from the
// imported work logs. Estimated deals are flagged and can be left out.
export default function DealResults({ market, t, creators = [] }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [includeEstimated, setIncludeEstimated] = useState(true);
  const [filter, setFilter] = useState('all');
  const [sort, setSort] = useState('per_user');
  const [open, setOpen] = useState(null);
  const [form, setForm] = useState(null);
  const [adding, setAdding] = useState(false);
  const [weekly, setWeekly] = useState(null); // { file_name, data, report }
  const [weeklyBusy, setWeeklyBusy] = useState(false);

  async function load() {
    try {
      const d = await api.getDeals();
      setData(d);
      setForm(Object.fromEntries(Object.entries(d.settings.rates).map(([c, v]) => [c, String(v)])));
      setLoadError(null);
    } catch (e) {
      setLoadError(e);
    }
  }
  useEffect(() => { load(); }, []);

  const settings = data?.settings;
  const inMarket = useMemo(
    () => (data?.deals || []).filter(d => market === 'all' || d.market === market),
    [data, market],
  );
  const counted = useMemo(() => inMarket.filter(d => includeEstimated || !d.estimated), [inMarket, includeEstimated]);
  const rows = useMemo(() => {
    if (!settings) return [];
    const list = counted
      .map(d => ({ ...d, o: outcomeOf(d, settings) }))
      .filter(d => filter === 'all' || (filter === 'estimated' ? d.estimated : d.o.outcome === filter));
    const by = {
      per_user: (a, b) => (a.o.per_user_cny ?? Infinity) - (b.o.per_user_cny ?? Infinity),
      cost: (a, b) => b.o.cost_cny - a.o.cost_cny,
      users: (a, b) => (b.users || 0) - (a.users || 0),
      date: (a, b) => String(a.deal_date || '').localeCompare(String(b.deal_date || '')),
    };
    return list.sort(by[sort]);
  }, [counted, settings, filter, sort]);

  if (loadError && !data) return <section className="card" style={{ marginBottom: 16 }}><ErrorCard error={loadError} onRetry={load} compact /></section>;
  if (!data) return null;

  async function saveSettings(patch) {
    try {
      const s = await api.saveDealSettings(patch);
      setData(d => ({ ...d, settings: s }));
      setForm(Object.fromEntries(Object.entries(s.rates).map(([c, v]) => [c, String(v)])));
    } catch (e) {
      toast.error(e.message);
    }
  }
  async function undo(imp) {
    if (!window.confirm(t('deals.undo_confirm', { file: imp.file_name || imp.id, count: imp.deals }))) return;
    try {
      await api.undoDealImport(imp.id);
      toast.success(t('deals.undone'));
      await load();
    } catch (e) {
      toast.error(e.message);
    }
  }

  // Weekly backend export: preview first, write only on confirm.
  async function pickWeekly(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setWeeklyBusy(true);
    try {
      const data = await readBase64(file);
      const report = await api.importWeekly({ file_name: file.name, data, apply: false });
      setWeekly({ file_name: file.name, data, report });
    } catch (err) {
      toast.error(dealErrorText(err, t));
    }
    setWeeklyBusy(false);
  }
  async function applyWeekly() {
    setWeeklyBusy(true);
    try {
      const r = await api.importWeekly({ file_name: weekly.file_name, data: weekly.data, apply: true });
      toast.success(t('deals.weekly_done', {
        matched: r.matched.length,
        added: r.matched.reduce((a, m) => a + m.added, 0),
        updated: r.matched.reduce((a, m) => a + m.updated, 0),
      }));
      setWeekly(null);
      await load();
    } catch (err) {
      toast.error(dealErrorText(err, t));
    }
    setWeeklyBusy(false);
  }

  const sum = summarize(counted, settings);
  const real = summarize(inMarket.filter(d => !d.estimated && d.payments.length), settings);
  const tiers = byPriority(counted, settings);
  const good = sum.per_user_cny != null && sum.per_user_cny <= settings.target_cny;
  // Notes of the import batches behind what is on screen.
  const shown = data.imports.filter(i => market === 'all' || (i.options?.market || 'PK') === market);
  const basisOf = shown.filter(i => i.estimate_basis);
  const drops = shown.map(i => ({ ...i, flags: i.options?.cost_flags || i.options?.drop })).filter(i => i.flags?.deals?.length);
  const currencies = [...new Set(inMarket.map(d => d.currency || 'PKR'))];

  const card = (label, value, sub, cls = '') => (
    <div className={`kpi ${cls}`}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {sub && <div className="kpi-sub">{sub}</div>}
    </div>
  );
  const payoffRows = [
    { key: 'all', label: t('deals.payoff_all'), value: sum.per_user_cny, deals: sum.deals, users: sum.users },
    ...Object.entries(tiers).map(([p, s]) => ({ key: p, label: p, value: s.per_user_cny, deals: s.deals, users: s.users })),
  ];

  return (
    <section className="card" style={{ marginBottom: 16 }}>
      <h3 className="section-title">{t('deals.title')}</h3>
      <p className="section-hint">
        {t('deals.hint', { target: settings.target_cny })}
      </p>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => setAdding(true)}>{t('deals.add_deal')}</button>
        <label className="btn btn-secondary btn-sm" style={{ cursor: weeklyBusy ? 'wait' : 'pointer' }}>
          {weeklyBusy && !weekly ? t('common.loading') : t('deals.weekly_import')}
          <input type="file" accept=".xlsx,.csv" className="sr-only" onChange={pickWeekly} disabled={weeklyBusy} />
        </label>
      </div>

      {weekly && (
        <div style={{ background: 'var(--bg-sunken)', borderRadius: 'var(--radius-sm)', padding: '14px 16px', marginBottom: 16 }}>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 4 }}>
            {t('deals.weekly_preview', { file: weekly.file_name, rows: weekly.report.rows, matched: weekly.report.matched.length })}
          </div>
          <p className="section-hint" style={{ marginBottom: 8 }}>{t('deals.weekly_hint')}</p>
          {weekly.report.matched.length > 0 ? (
            <div className="table-container" style={{ marginBottom: 8 }}>
              <table>
                <thead><tr><th>{t('deals.col_creator')}</th><th>APP ID</th><th>{t('deals.weekly_col_weeks')}</th><th>{t('deals.weekly_col_change')}</th><th>{t('deals.col_users')}</th><th>{t('deals.col_paid')}</th></tr></thead>
                <tbody>
                  {weekly.report.matched.map(m => (
                    <tr key={m.deal_id}>
                      <td>{m.name}</td>
                      <td className="num">{m.app_id}</td>
                      <td className="num">{m.weeks}</td>
                      <td style={{ fontSize: 12 }}>{t('deals.weekly_change', { added: m.added, updated: m.updated })}</td>
                      <td className="num">{m.users}</td>
                      <td className="num">{fmtMoneyCur(m.paid, m.currency || 'PKR')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p style={{ fontSize: 13, color: 'var(--warning)', margin: '0 0 8px' }}>{t('deals.weekly_none')}</p>
          )}
          {weekly.report.unmatched.length > 0 && (
            <p style={{ fontSize: 12, color: 'var(--warning)', margin: '0 0 8px' }}>{t('deals.weekly_unmatched', { ids: weekly.report.unmatched.join('、') })}</p>
          )}
          {weekly.report.skipped > 0 && (
            <p className="section-hint" style={{ marginBottom: 8 }}>{t('deals.weekly_skipped', { n: weekly.report.skipped })}</p>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-primary btn-sm" disabled={weeklyBusy || !weekly.report.matched.length} onClick={applyWeekly}>
              {weeklyBusy ? t('common.loading') : t('deals.weekly_apply')}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setWeekly(null)}>{t('common.cancel')}</button>
          </div>
        </div>
      )}

      {adding && <DealForm creators={creators} t={t} onClose={() => setAdding(false)} onSaved={load} />}

      {inMarket.length === 0 ? (
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>{t('deals.empty')}</p>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 12 }}>
            {currencies.map(c => (
              <div className="form-group" style={{ margin: 0 }} key={c}>
                <label className="form-label" htmlFor={`deal-rate-${c}`}>{t('deals.rate', { currency: c })}</label>
                <input id={`deal-rate-${c}`} className="form-input" type="number" min="0.1" step="0.1" style={{ width: 110 }}
                  value={form[c] ?? ''} onChange={e => setForm(f => ({ ...f, [c]: e.target.value }))}
                  onBlur={() => Number(form[c]) !== settings.rates[c] && Number(form[c]) > 0 && saveSettings({ rates: { [c]: Number(form[c]) } })} />
              </div>
            ))}
            <div style={{ paddingBottom: 6 }}>
              <span className="badge badge-orange">{t('deals.target_fixed', { target: settings.target_cny })}</span>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)', paddingBottom: 8 }}>
              <input type="checkbox" checked={includeEstimated} onChange={e => setIncludeEstimated(e.target.checked)} />
              {t('deals.include_estimated', { count: inMarket.filter(d => d.estimated).length })}
            </label>
          </div>

          <div className="kpi-grid" style={{ marginBottom: 10 }}>
            {card(t('deals.card_creators'), sum.deals, sum.estimated ? t('deals.card_creators_est', { count: sum.estimated }) : null)}
            {card(t('deals.card_cost'), fmtCny(sum.cost_cny), Object.entries(sum.by_currency).map(([c, v]) => fmtMoneyCur(v, c)).join(' · '))}
            {card(t('deals.card_users'), sum.users.toLocaleString('en-US'))}
            {card(t('deals.card_per_user'), fmtCny(sum.per_user_cny), sum.per_user_local == null ? null : fmtMoneyCur(sum.per_user_local, sum.currency), sum.per_user_cny == null ? '' : good ? 'hero' : 'bad')}
            {card(t('deals.card_outcomes'), `${sum.profitable} / ${sum.unprofitable}`, t('deals.card_outcomes_sub', { none: sum.no_users, pending: sum.pending }))}
          </div>
          <p className="section-hint">
            {t('deals.real_only', { count: real.deals, per_user: fmtCny(real.per_user_cny), users: real.users })}
            {includeEstimated && sum.estimated > 0 && basisOf.map(i => (
              <React.Fragment key={i.id}> {t('deals.estimate_basis', {
                market: t(`outreach.country_${i.options?.market || 'PK'}`),
                settled: i.estimate_basis.settled,
                users: Math.round(i.estimate_basis.avg_users),
                paid: fmtMoneyCur(i.estimate_basis.avg_paid_pkr, i.options?.currency || 'PKR'),
                prepay: fmtMoneyCur(i.estimate_basis.avg_prepay_pkr, i.options?.currency || 'PKR'),
              })}</React.Fragment>
            ))}
          </p>

          {drops.map(i => (
            <p key={i.id} style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 12px' }}>
              {t('deals.dropped_line', { market: t(`outreach.country_${i.options?.market || 'PK'}`), count: i.flags.deals.length, max: i.flags.max_cny, names: i.flags.deals.map(d => d.name).join('、') })}
            </p>
          ))}

          <h4 style={{ fontSize: 13, fontWeight: 700, margin: '18px 0 2px' }}>{t('deals.payoff_title')}</h4>
          <PayoffBars rows={payoffRows} target={settings.target_cny} t={t} />

          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 8 }}>
            <div className="form-group" style={{ margin: 0 }}>
              <label className="form-label" htmlFor="deal-filter">{t('deals.filter')}</label>
              <select id="deal-filter" className="form-input" value={filter} onChange={e => setFilter(e.target.value)}>
                {['all', 'profitable', 'unprofitable', 'no_users', 'pending', 'estimated'].map(f => <option key={f} value={f}>{t(`deals.filter_${f}`)}</option>)}
              </select>
            </div>
            <div className="form-group" style={{ margin: 0 }}>
              <label className="form-label" htmlFor="deal-sort">{t('creators.sort')}</label>
              <select id="deal-sort" className="form-input" value={sort} onChange={e => setSort(e.target.value)}>
                {SORTS.map(s => <option key={s} value={s}>{t(`deals.sort_${s}`)}</option>)}
              </select>
            </div>
          </div>

          <div className="table-container">
            <table>
              <thead>
                <tr>
                  <th>{t('deals.col_creator')}</th>
                  <th>{t('deals.col_date')}</th>
                  <th>{t('deals.col_prepay')}</th>
                  <th>{t('deals.col_paid')}</th>
                  <th>{t('deals.col_cost')}</th>
                  <th>{t('deals.col_cost_cny')}</th>
                  <th>{t('deals.col_users')}</th>
                  <th>{t('deals.col_per_user')}</th>
                  <th>{t('deals.col_outcome')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(d => (
                  <React.Fragment key={d.id}>
                    <tr>
                      <td>
                        <button type="button" onClick={() => setOpen(open === d.id ? null : d.id)} aria-expanded={open === d.id}
                          style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-primary)', textAlign: 'left', font: 'inherit' }}>
                          {open === d.id ? '▾' : '▸'} {d.name}
                        </button>
                        {d.estimated && <span className="badge badge-orange" style={{ marginLeft: 6 }} title={d.estimate_note || ''}>{t('deals.estimated')}</span>}
                        {d.matched_priority && <span className="badge badge-purple" style={{ marginLeft: 6 }}>{d.matched_priority}</span>}
                        {d.import_id === 'manual' && d.payments.length < WEEKS && (
                          <span className="badge badge-blue" style={{ marginLeft: 6 }}>{t('deals.week_progress', { n: d.payments.length, total: WEEKS })}</span>
                        )}
                      </td>
                      <td className="num" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{d.deal_date || '-'}</td>
                      <td className="num">{d.prepay_pkr == null ? '-' : fmtPkr(d.prepay_pkr)}</td>
                      <td className="num">{fmtPkr(d.paid_pkr)}</td>
                      <td className="num">{fmtMoneyCur(d.o.cost, d.o.currency)}</td>
                      <td className="num">{fmtCny(d.o.cost_cny)}</td>
                      <td className="num">{d.users}</td>
                      <td className="num" style={{ fontWeight: 600, color: d.o.per_user_cny == null ? undefined : d.o.per_user_cny <= settings.target_cny ? 'var(--success)' : 'var(--danger)' }}>{fmtCny(d.o.per_user_cny)}</td>
                      <td><span className={`badge ${OUTCOME_BADGE[d.o.outcome]}`}>{t(`deals.outcome_${d.o.outcome}`)}</span></td>
                    </tr>
                    {open === d.id && (
                      <tr>
                        <td colSpan={9} style={{ background: 'var(--bg-sunken)', fontSize: 12 }}>
                          <div style={{ marginBottom: 6, color: 'var(--text-secondary)' }}>
                            {d.link && (/^https?:\/\//.test(d.link)
                              ? <a href={d.link} target="_blank" rel="noopener noreferrer">{d.link}</a>
                              : <span>{d.link}</span>)}
                            {d.app_id && <span style={{ marginLeft: 12 }}>APP ID {d.app_id}</span>}
                            {d.deal_status && <span style={{ marginLeft: 12 }}>{d.deal_status}</span>}
                            {d.prepay_note && <span style={{ marginLeft: 12 }}>{d.prepay_note}</span>}
                          </div>
                          {d.payments.length === 0 ? (
                            <div style={{ color: 'var(--text-muted)' }}>{t('deals.no_payments')}</div>
                          ) : d.payments.map(p => (
                            <div key={p.id} style={{ display: 'flex', gap: 12, flexWrap: 'wrap', color: p.counted ? undefined : 'var(--text-muted)' }}>
                              <span style={{ minWidth: 84 }}>{p.pay_date || '-'}</span>
                              <span style={{ minWidth: 84 }}>{fmtMoneyCur(p.amount_pkr, d.o.currency)}</span>
                              <span style={{ minWidth: 84 }}>{p.users_cumulative == null ? '' : t('deals.users_so_far', { count: p.users_cumulative })}</span>
                              {!p.counted && <span>{t('deals.in_cumulative')}</span>}
                              {p.round > 1 && <span>{t('deals.round', { n: p.round })}</span>}
                              {p.estimated ? <span className="badge badge-orange">{t('deals.estimated')}</span> : <span style={{ color: 'var(--text-muted)' }}>{p.raw}</span>}
                            </div>
                          ))}
                          {d.notes && <div style={{ marginTop: 6, color: 'var(--text-muted)', whiteSpace: 'pre-wrap' }}>{d.notes}</div>}
                          <DealEdit deal={d} t={t} onChanged={load} />
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {data.imports.length > 0 && (
        <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)', fontSize: 12, color: 'var(--text-muted)' }}>
          {data.imports.map(i => (
            <div key={i.id} style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              {i.options?.kind === 'weekly' ? (
                <span>{t('deals.import_line_weekly', { file: i.file_name || '-', at: String(i.created_at || '').slice(0, 16), count: i.deals })}</span>
              ) : (
                <>
                  <span>{t('deals.import_line', { file: i.file_name || '-', at: String(i.created_at || '').slice(0, 16), count: i.deals, estimated: i.estimated })}</span>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => undo(i)}>{t('deals.undo')}</button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
