// Scoring proposals: how the AI score's prompt changes. A proposal is
// backtested on stored text. Manual and automatic releases both preserve
// a control group on the old version and support rollback.
// The page also shows the calibration it is judged against: the newest
// frozen weekly ROI analysis, per tier.
import React, { useEffect, useState } from 'react';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import ErrorCard from '../components/ErrorCard';

const STATUS_BADGE = {
  draft: 'badge-gray', backtested: 'badge-purple', deferred: 'badge-orange', approved: 'badge-purple', active: 'badge-green', rejected: 'badge-red', rolled_back: 'badge-orange',
};
const SCORERS = ['candidate', 'current', 'current_stored', 'rule'];
const TIERS = ['P1', 'P2', 'P3'];

const pct = (x, d = 0) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`);
const num = (x, d = 2) => (x == null ? '—' : Number(x).toFixed(d));
const when = (v) => (v ? new Date(v).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

/** Lines the proposal removes and adds, against the prompt it replaces. */
function PromptDiff({ base, next, baseBuilder, builder, t }) {
  const a = String(base || '').split('\n');
  const b = String(next || '').split('\n');
  const removed = a.filter(l => l.trim() && !b.includes(l));
  const added = b.filter(l => l.trim() && !a.includes(l));
  return (
    <div style={{ fontSize: 12, display: 'grid', gap: 4 }}>
      {baseBuilder !== builder && <div>{t('scoring.builder_change', { from: baseBuilder, to: builder })}</div>}
      {!removed.length && !added.length && <div style={{ color: 'var(--text-muted)' }}>{t('scoring.no_text_change')}</div>}
      {removed.map((l, i) => <pre key={`r${i}`} className="diff-line" style={{ margin: 0, whiteSpace: 'pre-wrap', color: 'var(--red, #b42318)' }}>− {l}</pre>)}
      {added.map((l, i) => <pre key={`a${i}`} className="diff-line" style={{ margin: 0, whiteSpace: 'pre-wrap', color: 'var(--green, #067647)' }}>+ {l}</pre>)}
    </div>
  );
}

const pp = (x) => (x == null ? '—' : `${x >= 0 ? '+' : ''}${Math.round(x * 100)}pp`);
const gapText = (g) => (g?.gap == null ? '—' : `${pp(g.gap)} [${pp(g.ci?.[0])}, ${pp(g.ci?.[1])}]`);

function BacktestReport({ b, complete, t }) {
  const [half, setHalf] = useState('test');
  if (!b) return null;
  const h = b.halves?.[half];
  return (
    <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong>{t('scoring.backtest')}</strong>
        {complete === false && <span className="badge badge-red">{b.llm_unavailable ? t('scoring.incomplete_unavailable', { code: b.llm_unavailable.code }) : t('scoring.incomplete', { a: b.errors?.candidate || 0, b: (b.errors?.current || 0) + (b.errors?.noise || 0) })}</span>}
        <span style={{ color: 'var(--text-secondary)' }}>{t('scoring.split', { date: b.split_at })}</span>
        <select className="form-input" style={{ width: 'auto' }} value={half} onChange={e => setHalf(e.target.value)} aria-label={t('scoring.half')}>
          <option value="test">{t('scoring.half_test')}</option>
          <option value="analysis">{t('scoring.half_analysis')}</option>
        </select>
      </div>
      <div style={{ color: 'var(--text-secondary)' }}>{t('scoring.population', {
        channels: b.population.channels, deals: h?.deals ?? 0, sent: h?.sent ?? 0,
        saved: b.population.inputs_saved, row: b.population.inputs_from_channel_row, notitles: b.population.inputs_without_titles, refreshed: b.population.inputs_maybe_refreshed,
      })}{b.population.excluded_by_time != null ? ' ' + t('scoring.cutoff', { count: b.population.excluded_by_time }) : b.population.inputs_refresh_unknown != null && ` ${t('scoring.refresh_states', { yes: b.population.inputs_maybe_refreshed, no: b.population.inputs_not_refreshed, unknown: b.population.inputs_refresh_unknown })}`}</div>
      {h && h.sent_before != null && (
        <div style={{ color: 'var(--text-secondary)' }}>{t('scoring.reply_sources', { date: b.reply_verification?.compare_before, before: h.sent_before, legacy: h.sent_legacy ?? h.sent - (h.sent_verified || 0), synced: h.sent_synced ?? h.sent_verified ?? 0 })}</div>
      )}
      {b.replies_observed_until && (
        <div style={{ color: 'var(--text-secondary)' }}>{t(b.replies_observed_source === 'reply_sync' ? 'scoring.observed_sync' : 'scoring.observed_inferred', { at: b.replies_observed_until.slice(0, 16).replace('T', ' ') })}</div>
      )}
      {h && (
        <div className="table-container">
          <table>
            <thead>
              <tr>
                <th>{t('scoring.scorer')}</th>
                <th>{t('scoring.spearman')}</th>
                {TIERS.map(x => <th key={x}>{t('scoring.reply_tier', { tier: x })}</th>)}
                <th>{t('scoring.tiers')}</th>
                {h.scorers.candidate?.tier_gap && <th>{t('scoring.gap')}</th>}
                {h.scorers.candidate?.tier_gap_before && <th>{t('scoring.gap_before', { date: b.reply_verification?.compare_before })}</th>}
              </tr>
            </thead>
            <tbody>
              {SCORERS.map(s => {
                const r = h.scorers[s];
                if (!r) return null;
                return (
                  <tr key={s}>
                    <td style={{ minWidth: 190 }}>{t(`scoring.scorer_${s}`, { candidate: b.candidate, current: b.current })}</td>
                    <td className="num">{r.spearman_value.rho == null ? `— (n=${r.spearman_value.n})` : `${num(r.spearman_value.rho)} [${num(r.spearman_value.ci?.[0])}, ${num(r.spearman_value.ci?.[1])}] n=${r.spearman_value.n}`}</td>
                    {TIERS.map(x => {
                      const c = r.reply_by_tier[x];
                      return <td key={x} className="num">{c.sent ? `${pct(c.rate)} (${c.replied}/${c.sent}) [${pct(c.ci?.[0])}, ${pct(c.ci?.[1])}]` : '—'}</td>;
                    })}
                    <td className="num">{TIERS.map(x => `${x} ${r.tiers[x]}`).join(' · ')}</td>
                    {r.tier_gap && <td className="num">{gapText(r.tier_gap)}</td>}
                    {r.tier_gap_before && <td className="num">{gapText(r.tier_gap_before)}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {h?.gap_vs_current && (
        <div>
          {h.gap_vs_current.diff == null ? t('scoring.gap_diff_none') : t('scoring.gap_diff', { diff: pp(h.gap_vs_current.diff), lo: pp(h.gap_vs_current.diff_ci?.[0]), hi: pp(h.gap_vs_current.diff_ci?.[1]), n: h.gap_vs_current.n })}
          {h.gap_vs_current_before && ' '}
          {h.gap_vs_current_before && (h.gap_vs_current_before.diff == null
            ? t('scoring.gap_diff_before_none', { date: b.reply_verification?.compare_before })
            : t('scoring.gap_diff_before', { date: b.reply_verification?.compare_before, diff: pp(h.gap_vs_current_before.diff), lo: pp(h.gap_vs_current_before.diff_ci?.[0]), hi: pp(h.gap_vs_current_before.diff_ci?.[1]), n: h.gap_vs_current_before.n }))}
        </div>
      )}
      <div>{t('scoring.agreement', {
        n: b.agreement.channels, same: pct(b.agreement.same_tier, 1), mad: num(b.agreement.mean_abs_diff), mean: num(b.agreement.mean_diff), max: b.agreement.max_abs_diff ?? '—',
      })} {t('scoring.kappa', { chance: pct(b.agreement.chance_agreement, 1), kappa: num(b.agreement.kappa) })} <span style={{ color: 'var(--text-secondary)' }}>{Object.entries(b.agreement.tier_moves || {}).map(([k, v]) => `${k} ${v}`).join(' · ')}</span></div>
      {b.noise && (
        <div>{t('scoring.noise', {
          n: b.noise.channels, sample: b.noise.sample, version: b.noise.version, same: pct(b.noise.same_tier, 1), chance: pct(b.noise.chance_agreement, 1), kappa: num(b.noise.kappa), mad: num(b.noise.mean_abs_diff),
        })} <span style={{ color: 'var(--text-secondary)' }}>{Object.entries(b.noise.by_stratum || {}).map(([k, v]) => `${k} ${v}`).join(' · ')}</span></div>
      )}
      <div style={{ color: 'var(--text-secondary)' }}>{t('scoring.cost', { cost: `$${num(b.cost_usd, 3)}`, model: b.model || '—', errors: (b.errors?.candidate || 0) + (b.errors?.current || 0) + (b.errors?.noise || 0) })}</div>
      <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--text-secondary)', fontSize: 12 }}>
        {(b.notes || []).map(n => <li key={n}>{n}</li>)}
      </ul>
    </div>
  );
}

function Proposal({ p, state, onAction, busy, t }) {
  const [open, setOpen] = useState(p.status !== 'rejected' && p.status !== 'rolled_back');
  const [detail, setDetail] = useState(null);
  const [share, setShare] = useState(50);
  useEffect(() => {
    if (open && !detail) api.getScoringProposal(p.id).then(setDetail).catch(() => {});
  }, [open, detail, p.id]);
  useEffect(() => { setDetail(null); }, [p.status, p.backtested_at]);
  const live = state.experiment?.proposal_id === p.id;
  return (
    <div className="card" style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong>{p.version}</strong>
        <span>{p.title}</span>
        <span className={`badge ${STATUS_BADGE[p.status] || 'badge-gray'}`}>{t(`scoring.status_${p.status}`)}</span>
        {p.backtest_running && <span className="badge badge-purple">{t('scoring.backtest_running')}</span>}
        <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{t('scoring.by', { author: t(`scoring.author_${p.author}`), base: p.base_version, at: when(p.created_at) })}</span>
        <button type="button" className="btn btn-secondary btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setOpen(!open)}>{open ? t('scoring.hide') : t('scoring.show')}</button>
      </div>
      {open && (
        <>
          {p.rationale && <p style={{ margin: 0 }}>{p.rationale}</p>}
          {detail && <PromptDiff base={detail.base_system_prompt} next={detail.system_prompt} baseBuilder={detail.base_builder} builder={detail.builder} t={t} />}
          {p.backtest && <BacktestReport b={p.backtest} complete={p.backtest_complete} t={t} />}
          <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--text-secondary)' }}>
            {(p.events || []).map(e => (
              <li key={e.id}>{when(e.created_at)} · {e.from_status ? `${t(`scoring.status_${e.from_status}`)} → ` : ''}{t(`scoring.status_${e.to_status}`)} · {t(`scoring.actor_${e.actor}`)}{e.note ? ` · ${e.note}` : ''}</li>
            ))}
          </ol>
        </>
      )}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        {p.status === 'backtested' && (
          <>
            <label className="form-label" style={{ margin: 0 }} htmlFor={`share-${p.id}`}>{t('scoring.control_share')}</label>
            <input id={`share-${p.id}`} className="form-input" style={{ width: 80 }} type="number" min={10} max={90} step={5} value={share} onChange={e => setShare(Number(e.target.value))} />
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || !!state.experiment || p.backtest_complete === false}
              title={state.experiment ? t('scoring.experiment_running') : p.backtest_complete === false ? t('scoring.incomplete_hint') : undefined}
              onClick={() => window.confirm(t('scoring.confirm_approve', { version: p.version, share, base: p.base_version })) && onAction('approve', p.id, { control_share: share / 100 })}>
              {t('scoring.approve')}
            </button>
          </>
        )}
        {['draft', 'backtested'].includes(p.status) && !p.backtest_running && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onAction('backtest', p.id)}>{p.backtest ? t('scoring.rerun') : t('scoring.run_backtest')}</button>
        )}
        {p.status === 'backtested' && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
            onClick={() => { const note = window.prompt(t('scoring.defer_reason', { version: p.version })); if (note !== null) onAction('defer', p.id, { note: note || null }); }}>
            {t('scoring.defer')}
          </button>
        )}
        {p.status === 'deferred' && (
          <>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{t('scoring.deferred_note', { base: p.base_version })}</span>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => window.confirm(t('scoring.confirm_resume', { version: p.version })) && onAction('resume', p.id)}>{t('scoring.resume')}</button>
          </>
        )}
        {['draft', 'backtested', 'deferred', 'approved'].includes(p.status) && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => window.confirm(t('scoring.confirm_reject', { version: p.version })) && onAction('reject', p.id)}>{t('scoring.reject')}</button>
        )}
        {p.status === 'active' && live && (
          <button type="button" className="btn btn-danger btn-sm" disabled={busy}
            onClick={() => window.confirm(t('scoring.confirm_rollback', { version: p.version, base: p.base_version })) && onAction('rollback', p.id)}>
            {t('scoring.rollback', { base: p.base_version })}
          </button>
        )}
      </div>
    </div>
  );
}

function CreatorRange({ check, t }) {
  if (!check) return '—';
  if (check.unlinked) return t('scoring.creator_missing');
  if (check.zero_users) return t('scoring.creator_zero');
  if (!check.range) return t('scoring.creator_few');
  return `¥${num(check.range[0])} – ¥${num(check.range[1])}`;
}

export default function ScoringPage() {
  const [market, setMarket] = useState('all');
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(null);

  async function load() {
    try {
      setData(await api.getScoring());
      setLoadError(null);
    } catch (e) {
      setLoadError(e);
    }
  }
  useEffect(() => { load(); }, []);
  // A backtest runs in the background: look again until it is done.
  const running = data?.proposals?.some(p => p.backtest_running);
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [running]);

  async function act(kind, id, body) {
    setBusy(true);
    setActionError(null);
    try {
      if (kind === 'propose_v4') await api.createScoringProposal({ kind: 'v4' });
      else if (kind === 'propose_agent') await api.createScoringProposal({ kind: 'agent' });
      else await api.scoringAction(id, kind, body || {});
      await load();
    } catch (e) {
      setActionError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  if (loadError && !data) return <div className="page-container"><ErrorCard error={loadError} onRetry={load} /></div>;
  if (!data) return <div className="page-container"><p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p></div>;
  const { state, arms, proposals, calibration } = data;
  const tiers = calibration?.markets?.[market] || calibration?.tiers;
  const hasCheck = TIERS.some(x => tiers?.[x]?.creator_sensitivity);

  return (
    <div className="page-container fade-in">
      <div className="page-header">
        <h2>{t('scoring.title')}</h2>
        <p>{t('scoring.subtitle')}</p>
      </div>

      <div className="card" style={{ display: 'grid', gap: 6 }}>
        <div><strong>{t('scoring.in_force')}</strong> {state.version}</div>
        {state.experiment
          ? <div>{t('scoring.experiment', {
            treatment: state.experiment.treatment, control: state.experiment.control, share: pct(state.experiment.control_share),
            since: when(state.experiment.started_at), t_n: arms.treatment || 0, c_n: arms.control || 0,
          })}</div>
          : <div style={{ color: 'var(--text-secondary)' }}>{t('scoring.no_experiment')}</div>}
        <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>{t('scoring.rules')}</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
          {data.v4_available && <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => act('propose_v4')}>{t('scoring.propose_v4')}</button>}
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => act('propose_agent')}>{t('scoring.propose_agent')}</button>
        </div>
        {actionError && <div style={{ color: 'var(--red, #b42318)' }}>{actionError}</div>}
      </div>

      {calibration && (
        <div className="card" style={{ display: 'grid', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <strong>{t('scoring.calibration', { at: when(calibration.created_at) })}</strong>
            <select className="form-input" style={{ width: 'auto' }} aria-label={t('scoring.market_filter')}
              value={market} onChange={e => setMarket(e.target.value)}>
              <option value="all">{t('scoring.all_markets')}</option>
              {Object.keys(calibration.markets || {}).map(m => <option key={m}>{m}</option>)}
            </select>
          </div>
          <div className="table-container">
            <table>
              <thead><tr><th>{t('scoring.tier')}</th><th>{t('scoring.sent')}</th><th>{t('scoring.reply_rate')}</th><th>{t('scoring.deal_rate')}</th><th>{t('scoring.deals')}</th><th>{t('scoring.users_per_deal')}</th><th>{t('scoring.fee_per_deal')}</th><th>{t('scoring.cost_per_user')}</th>
                {hasCheck && <><th>{t('scoring.creator_count')}</th><th>{t('scoring.creator_range')}</th></>}
              </tr></thead>
              <tbody>
                {TIERS.map(x => {
                  const r = tiers[x];
                  if (!r) return null;
                  return (
                    <tr key={x}>
                      <td>{x}</td>
                      <td className="num">{r.funnel.sent}</td>
                      <td className="num">{pct(r.funnel.reply.rate)} [{pct(r.funnel.reply.lo)}, {pct(r.funnel.reply.hi)}]</td>
                      <td className="num">{pct(r.funnel.cooperated.rate, 1)}</td>
                      <td className="num">{r.deals.deals}</td>
                      <td className="num">{num(r.deals.users_per_deal, 1)}</td>
                      <td className="num">{r.deals.fee_per_deal == null ? '—' : `¥${num(r.deals.fee_per_deal, 0)}`}</td>
                      <td className="num">{r.deals.cost_per_user == null ? '—' : `¥${num(r.deals.cost_per_user)}`}{r.deals.cost_per_user_ci ? ` [${num(r.deals.cost_per_user_ci[0], 1)}, ${num(r.deals.cost_per_user_ci[1], 1)}]` : ''}</td>
                      {hasCheck && <>
                        <td className="num">{r.creator_sensitivity?.creators ?? '—'}</td>
                        <td className="num"><CreatorRange check={r.creator_sensitivity} t={t} /></td>
                      </>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="section-hint">{t(hasCheck ? 'scoring.creator_note' : 'scoring.creator_old')}</p>
        </div>
      )}

      <div style={{ display: 'grid', gap: 12 }}>
        {!proposals.length && <p style={{ color: 'var(--text-muted)' }}>{t('scoring.none')}</p>}
        {proposals.map(p => <Proposal key={p.id} p={p} state={state} onAction={act} busy={busy} t={t} />)}
      </div>
    </div>
  );
}
