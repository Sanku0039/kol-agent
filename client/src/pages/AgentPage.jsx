import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { useToast } from '../components/Toast';
import { useI18n } from '../i18n';
import { Funnel } from './OutreachPage';
import { funnelOf } from '../utils/kolStage';
import DispatchPanel from './DispatchPanel';

const STEP_BADGE = {
  pending: 'badge-gray', running: 'badge-purple', done: 'badge-green',
  waiting: 'badge-orange', error: 'badge-red', skipped: 'badge-gray',
};
const RUN_BADGE = { running: 'badge-purple', done: 'badge-green', error: 'badge-red', stopped: 'badge-gray', quota_exhausted: 'badge-orange', llm_unavailable: 'badge-orange' };

function fmtTime(v) {
  if (!v) return '-';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
const usd = (v) => `$${Number(v || 0).toFixed(3)}`;

// One line per step, in plain words, from the numbers the server logged.
// Share of the prompt tokens DeepSeek served from its prefix cache (billed far lower).
const cacheHit = (d, t) => (d.input_tokens > 0 ? ` · ${t('agent.cache_hit', { pct: Math.round((100 * (d.cache_hit_tokens || 0)) / d.input_tokens) })}` : '');

function stepText(step, t) {
  const d = step.detail || {};
  if (step.status === 'error') return step.error;
  if (step.key === 'plan' && d.enabled === false) return t('agent.plan_off');
  if (step.status === 'pending' || (step.status === 'skipped' && !step.detail?.reason) || !step.detail) return null;
  switch (step.key) {
    case 'plan':
      return t('agent.plan_text', {
        searched: (d.searched || []).length, units: d.units, budget: d.budget?.agent?.units, adds: d.adds, retires: d.retires,
        stop: t(`agent.plan_stop_${d.stop_reason}`),
      });
    case 'search': {
      const arms = d.arms
        ? t('agent.search_arms', {
          fixed_new: d.arms.fixed.new, fixed_units: d.arms.fixed.units, agent_new: d.arms.agent.new, agent_units: d.arms.agent.units, shared: d.arms.shared,
        })
        : '';
      // Runs before the queue (schema 3) have no d.new: their count was the new channels.
      const fresh = d.new ?? step.count;
      const queue = d.processed != null && (d.queued || d.from_queue)
        ? t('agent.search_queue', { count: d.processed, from_queue: d.from_queue, queued: d.queued, left: d.queue_left })
        : '';
      return (step.count === 0
        ? t('agent.search_none', { found: d.found, duplicates: d.duplicates })
        : t('agent.search_text', { found: d.found, duplicates: d.duplicates, count: fresh, quota: d.quota_used }) + queue) + arms;
    }
    case 'contacts':
      return t('agent.contacts_text', { checked: d.checked, email: d.with_email, other: d.other_only, none: d.none }) + (d.missing ? t('agent.missing', { count: d.missing }) : '');
    case 'score':
      if (d.llm_unavailable) return t('agent.score_unavailable', { reason: t(`agent.llm_${d.llm_unavailable.code === 'LLM_BUDGET_EXHAUSTED' ? 'cap' : 'balance'}`), requeued: d.requeued ?? 0 });
      return t('agent.score_text', { p1: d.P1 || 0, p2: d.P2 || 0, p3: d.P3 || 0, cost: usd(d.cost_usd) }) + cacheHit(d, t);
    case 'draft':
      if (d.reason === 'market_paused') return t('agent.draft_market_paused');
      if (!d.drafted && d.not_drafted?.held_for_review) return t('agent.held', { count: d.not_drafted.held_for_review });
      if (!d.drafted && d.not_drafted?.adjacent_review) return t('agent.adjacent_review', { count: d.not_drafted.adjacent_review });
      return d.reason === 'no_email'
        ? t('agent.draft_no_email')
        : t('agent.draft_text', { drafted: d.drafted, flagged: d.flagged, cost: usd(d.cost_usd) }) + cacheHit(d, t);
    case 'send':
      return t('agent.send_text', { queued: d.queued, waiting: d.waiting })
        + (d.reason ? ` ${t(`agent.reason_${d.reason}`)}` : '');
    default:
      return null;
  }
}

// What the keyword agent did, turn by turn: the action, the model's reason,
// and what the code made of it (refused actions say why).
function PlanDecisions({ decisions, t }) {
  if (!decisions?.length) return null;
  const argText = (a = {}) => a.keyword || (a.k ? `k=${a.k}` : '') || a.summary || '';
  return (
    <details style={{ marginTop: 6, fontSize: 12 }}>
      <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)' }}>{t('agent.plan_decisions', { n: decisions.length })}</summary>
      <ol style={{ margin: '6px 0 0', paddingLeft: 18, display: 'grid', gap: 4 }}>
        {decisions.map(d => (
          <li key={d.i}>
            {d.by === 'code' && <span className="badge badge-gray" style={{ marginRight: 6 }}>{t('agent.plan_by_code')}</span>}
            <code>{d.tool || '—'}</code>{argText(d.args) && <> <strong>{argText(d.args)}</strong></>}
            {d.tool === 'search_adjacent' && d.result?.keyword && <> <strong>{d.result.keyword}</strong></>}
            {d.result?.page != null && <span style={{ color: 'var(--text-secondary)' }}> · {t('agent.plan_page', { page: d.result.page })}</span>}
            {d.result?.new != null && <span className="num"> · +{d.result.new} / {d.result.units}</span>}
            {d.reason && <span style={{ color: 'var(--text-secondary)' }}> — {d.reason}</span>}
            {d.refused && <span className="badge badge-orange" style={{ marginLeft: 6 }}>{t('agent.plan_refused', { why: t(`agent.refused_${d.refused}`, { fixed: d.conflict || '', pct: Math.round((d.overlap || 0) * 100), expected: d.expected || '' }) })}</span>}
            {d.auto_retired && <span className="badge badge-orange" style={{ marginLeft: 6 }}>{t('agent.plan_auto_retired', { fixed: d.conflict || '', pct: Math.round((d.overlap || 0) * 100) })}</span>}
          </li>
        ))}
      </ol>
    </details>
  );
}

// What each page of each keyword brought (R0 per page), from the runs before
// this one, and from which page on a keyword brings nothing.
function KeywordPages({ rows, t }) {
  if (!rows?.length) return null;
  return (
    <details style={{ marginTop: 6, fontSize: 12 }}>
      <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)' }}>{t('agent.plan_pages')}</summary>
      <ul style={{ margin: '6px 0 0', paddingLeft: 18, display: 'grid', gap: 4 }}>
        {rows.map(r => (
          <li key={r.keyword}>
            <strong>{r.keyword}</strong>
            <span className="num"> · {r.pages.map(p => `p${p.page} ${p.r0}`).join(' · ')}</span>
            {r.dry_from_page != null && <span className="badge badge-orange" style={{ marginLeft: 6 }}>{t('agent.plan_dry_from', { page: r.dry_from_page })}</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

function AdjacentTrial({ trial, t }) {
  const { topic, keyword, outcome, evidence } = trial;
  return (
    <div className="timeline-text" style={{ marginTop: 8 }}>
      <span className="badge badge-purple">{t('agent.adjacent_title')}</span>{' '}
      {topic && <strong>{t(`agent.adjacent_${topic}`)} · {keyword}</strong>}
      <div>{evidence
        ? t('agent.adjacent_auto', { rates: evidence.map(e => (100 * e.new / e.units).toFixed(1)).join(' / ') })
        : t('agent.adjacent_manual')} · {t(`agent.adjacent_${trial.status}`)}</div>
      {trial.reason && <div>{trial.reason}</div>}
      {outcome && (
        <div>{t('agent.adjacent_outcome', { ...outcome, count: outcome.qualified.length })}</div>
      )}
      {outcome?.qualified.length > 0 && (
        <details>
          <summary style={{ cursor: 'pointer' }}>{t('agent.adjacent_shortlist')}</summary>
          {outcome.qualified.map(c => (
            <div key={c.youtube_id}>{c.tier} · <a href={`https://www.youtube.com/channel/${encodeURIComponent(c.youtube_id)}`} target="_blank" rel="noreferrer">{c.name}</a></div>
          ))}
        </details>
      )}
    </div>
  );
}

// The steps of a run (as stored with it) as a vertical timeline; the dot's
// colour is the step's status (done / running / waiting for you / error).
function RunSteps({ run, t }) {
  return (
    <ol className="timeline">
      {run.steps.map((s, i) => {
        const text = stepText(s, t);
        return (
          <li key={s.key} className={`timeline-step ${s.status}`}>
            <span className="timeline-dot" aria-hidden="true">{s.status === 'done' ? '✓' : s.status === 'error' ? '!' : i + 1}</span>
            <div className="timeline-body">
              <div className="timeline-title">
                <span>{t(`agent.step_${s.key}`)}</span>
                <span className={`badge ${STEP_BADGE[s.status] || 'badge-gray'}`}>{t(`agent.status_${s.status}`)}</span>
              </div>
              {text && <div className="timeline-text">{text}</div>}
              {s.key === 'plan' && s.detail?.adjacent && <AdjacentTrial trial={s.detail.adjacent} t={t} />}
              {s.key === 'plan' && (s.detail?.saturated?.retired?.length > 0 || s.detail?.saturated?.fixed?.length > 0) && (
                <div className="timeline-text">{t('agent.plan_saturated', {
                  retired: s.detail.saturated.retired.map(x => x.keyword).join(', ') || '—',
                  fixed: s.detail.saturated.fixed.map(x => x.keyword).join(', ') || '—',
                })}</div>
              )}
              {s.key === 'plan' && s.detail?.saturated?.back?.length > 0 && (
                <div className="timeline-text">{t('agent.plan_saturated_back', { keywords: s.detail.saturated.back.map(x => x.keyword).join(', ') })}</div>
              )}
              {s.key === 'plan' && s.detail?.searched?.some(x => x.by) && (
                <div className="timeline-text">{t('agent.plan_split', {
                  history: s.detail.searched.filter(x => x.by === 'code').length,
                  fresh: s.detail.searched.filter(x => x.by === 'model').length,
                })}</div>
              )}
              {s.key === 'plan' && s.detail?.history_skipped?.length > 0 && (
                <div className="timeline-text">{t('agent.plan_skipped', {
                  list: s.detail.history_skipped.map(x => `${x.keyword} (${t(`agent.refused_${x.why === 'invalid' ? 'bad_char' : x.why}`, { fixed: x.fixed || '', pct: Math.round((x.overlap || 0) * 100) })})`).join('; '),
                })}</div>
              )}
              {s.key === 'plan' && <PlanDecisions decisions={s.detail?.decisions} t={t} />}
              {s.key === 'plan' && <KeywordPages rows={s.detail?.keyword_pages} t={t} />}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

// Where all runs so far have got to: creators found, emailed, answered, signed.
function AgentKpis({ items, t }) {
  const f = funnelOf(items);
  const rate = (n) => (f.sent ? `${Math.round((n / f.sent) * 100)}%` : '-');
  const tiles = [
    ['found', f.found, t('roi_agent.step_reachable') + ` ${f.reachable}`, 'hero'],
    ['sent', f.sent, null, ''],
    ['replied', f.replied, rate(f.replied), ''],
    ['cooperated', f.cooperated, rate(f.cooperated), 'highlight'],
  ];
  return (
    <div className="kpi-grid">
      {tiles.map(([k, v, sub, cls]) => (
        <div key={k} className={`kpi ${cls}`}>
          <div className="kpi-label">{t(`roi_agent.step_${k}`)}</div>
          <div className="kpi-value">{v.toLocaleString('en-US')}</div>
          {sub && <div className="kpi-sub">{sub}</div>}
        </div>
      ))}
    </div>
  );
}

// Home of KOL Agent: one button runs search → contacts → score → draft →
// send; the log shows what each step did, and the funnel what came of it.
/** The settings form: the chosen market's own fixed list, and the limits. */
const formOf = (s) => ({
  market: s.market,
  keywords: (s.markets?.[s.market]?.fixed || s.keywords).join('\n'),
  max_new: s.max_new,
  daily_quota_cap: s.daily_quota_cap,
  run_quota_budget: s.run_quota_budget,
});

export default function AgentPage() {
  const { t,lang } = useI18n();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [outreach, setOutreach] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [tryAdjacent, setTryAdjacent] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const pollRef = useRef(null);

  async function load() {
    try {
      const [d, o] = await Promise.all([api.getAgentOverview(), api.getOutreachOverview().catch(() => null)]);
      setData(d);
      setOutreach(o);
      setForm(f => f || formOf(d.settings));
      setLoadError(null);
      return d;
    } catch (e) {
      setLoadError(e);
      return null;
    }
  }

  function poll() {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(async () => {
      const d = await load();
      if (!d?.running) { clearInterval(pollRef.current); pollRef.current = null; }
    }, 3000);
  }

  useEffect(() => {
    load().then(d => { if (d?.running) poll(); });
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, []);

  if (loadError && !data) return <div className="page-container"><p style={{ color: 'var(--danger)' }}>{loadError.message}</p></div>;
  if (!data || !form) return <div className="page-container"><p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p></div>;

  const { settings, quota, ready, runs } = data;
  const running=data.running_by_market ? data.running_by_market[form.market] : data.running;
  const keywords = form.keywords.split('\n').map(k => k.trim()).filter(Boolean);
  // The keyword agent's own list for this market (read-only here).
  const agentKeywords = settings.markets?.[form.market]?.agent || [];
  const estimate = (keywords.length + agentKeywords.length) * 100 + 60;
  const savedFixed = settings.markets?.[form.market]?.fixed || [];
  const dirty = form.market !== settings.market || form.keywords.trim() !== savedFixed.join('\n') || Number(form.max_new) !== settings.max_new
    || Number(form.daily_quota_cap) !== settings.daily_quota_cap || Number(form.run_quota_budget) !== settings.run_quota_budget;
  const formPatch = () => ({
    market: form.market, keywords, max_new: Number(form.max_new),
    daily_quota_cap: Number(form.daily_quota_cap), run_quota_budget: Number(form.run_quota_budget),
  });
  const latest = running || runs[0] || null;
  const notReady = !ready.youtube || !ready.llm;

  async function saveSettings(patch) {
    try {
      const s = await api.saveAgentSettings(patch);
      setData(d => ({ ...d, settings: s }));
      setForm(formOf(s));
      toast.success(t('agent.settings_saved'));
      return s;
    } catch (e) {
      toast.error(e.message);
      return null;
    }
  }

  async function start() {
    setBusy(true);
    try {
      if (dirty && !(await saveSettings(formPatch()))) { setBusy(false); return; }
      await api.startAgentRun({ try_adjacent: !!settings.keyword_agent_enabled && tryAdjacent });
      setTryAdjacent(false);
      toast.info(t('agent.started'));
      await load();
      poll();
    } catch (e) {
      toast.error(e.code === 'AGENT_RUNNING' ? t('agent.already_running') : e.message);
    }
    setBusy(false);
  }

  async function stop() {
    try {
      await api.stopAgentRun(running.id);
      toast.info(t('agent.stopping'));
    } catch (e) {
      toast.error(e.message);
    }
  }

  async function resume(id) {
    setBusy(true);
    try {
      await api.resumeAgentRun(id);
      await load();
      poll();
    } catch(error) {toast.error(error.message);}
    finally {setBusy(false);}
  }

  return (
    <div className="page-container fade-in">
      <div className="page-header">
        <h2>{t('agent.title')}</h2>
        <p>{t('agent.subtitle')}</p>
      </div>

      <div className="chip-row">
        {['youtube', 'llm', 'sender'].map(k => (
          <span key={k} className={`chip ${ready[k] ? 'ok' : 'bad'}`}>
            <span className="chip-dot" aria-hidden="true" />
            {t(`agent.ready_${k}`)} · {ready[k] ? t('agent.ready_ok') : t('agent.ready_missing')}
          </span>
        ))}
        <span className="chip">{t('agent.quota_left', { left: quota.remaining, limit: quota.dailyLimit })}</span>
      </div>

      {outreach?.items?.length > 0 && <AgentKpis items={outreach.items} t={t} />}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))', gap: 16, marginBottom: 16 }}>
        <section className="card">
          <h3 className="section-title" style={{ marginBottom: 14 }}>{t('agent.setup_title')}</h3>
          <div className="form-group">
            <label className="form-label" htmlFor="agent-market">{t('agent.market')}</label>
            <select
              id="agent-market"
              className="form-input"
              value={form.market}
              disabled={busy}
              onChange={e => {
                const m = e.target.value;
                setTryAdjacent(false);
                // Each market keeps its own saved list.
                setForm(f => ({ ...f, market: m, keywords: (settings.markets?.[m]?.fixed || data.default_keywords[m] || []).join('\n') }));
              }}
            >
              <option value="PK">{t('outreach.country_PK')}</option>
              <option value="IN">{t('outreach.country_IN')}</option>
              <option value="BD">{t('outreach.country_BD')}</option>
            </select>
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="agent-keywords">{t('agent.keywords')}</label>
            <textarea id="agent-keywords" className="form-input" rows={6} disabled={!!running} value={form.keywords} onChange={e => setForm(f => ({ ...f, keywords: e.target.value }))} style={{ fontFamily: 'inherit' }} />
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
              {t('agent.keywords_hint', { count: keywords.length + agentKeywords.length, quota: estimate, left: quota.remaining })}
            </p>
            {agentKeywords.length > 0 && (
              <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                {t('agent.agent_keywords', { list: agentKeywords.join(' · ') })}
              </p>
            )}
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="agent-max">{t('agent.max_new')}</label>
            <input id="agent-max" className="form-input" type="number" min="5" max="100" disabled={!!running} value={form.max_new} onChange={e => setForm(f => ({ ...f, max_new: e.target.value }))} style={{ maxWidth: 120 }} />
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t('agent.max_new_hint')}</p>
          </div>
          <div className="form-group" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <label className="form-label" htmlFor="agent-cap">{t('agent.daily_quota_cap')}</label>
              <input id="agent-cap" className="form-input" type="number" min="100" step="100" disabled={!!running} value={form.daily_quota_cap} onChange={e => setForm(f => ({ ...f, daily_quota_cap: e.target.value }))} style={{ maxWidth: 140 }} />
            </div>
            <div>
              <label className="form-label" htmlFor="agent-budget">{t('agent.run_quota_budget')}</label>
              <input id="agent-budget" className="form-input" type="number" min="100" step="100" disabled={!!running} value={form.run_quota_budget} onChange={e => setForm(f => ({ ...f, run_quota_budget: e.target.value }))} style={{ maxWidth: 140 }} />
            </div>
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4, flexBasis: '100%' }}>{t('agent.quota_cap_hint')}</p>
          </div>
          <div className="form-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              <input type="checkbox" checked={settings.schedule_enabled} onChange={e => saveSettings({ schedule_enabled: e.target.checked })} />
              {t('agent.schedule')}
            </label>
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t('agent.schedule_hint')}</p>
          </div>
          <div className="form-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              <input type="checkbox" checked={!!settings.keyword_agent_enabled} disabled={!!running} onChange={e => { setTryAdjacent(false); saveSettings({ keyword_agent_enabled: e.target.checked }); }} />
              {t('agent.keyword_agent')}
            </label>
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t('agent.keyword_agent_hint')}</p>
            {settings.keyword_agent_enabled && (
              <>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, marginTop: 12 }}>
                  <input type="checkbox" checked={tryAdjacent} disabled={!!running || busy} onChange={e => setTryAdjacent(e.target.checked)} />
                  {t('agent.adjacent_once')}
                </label>
                <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t('agent.adjacent_hint')}</p>
              </>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {running ? (
              <>
                <span style={{ fontSize: 13, color: 'var(--info)' }}>{t('agent.running_now')}</span>
                <button type="button" className="btn btn-secondary" onClick={stop}>{t('agent.stop')}</button>
              </>
            ) : (
              <button type="button" className="btn btn-primary" disabled={busy || notReady || !keywords.length || estimate > quota.remaining} onClick={start}>
                {t('agent.start')}
              </button>
            )}
            {!running && dirty && (
              <button type="button" className="btn btn-secondary" onClick={() => saveSettings(formPatch())}>
                {t('common.save')}
              </button>
            )}
          </div>
          {notReady && <p style={{ fontSize: 12, color: 'var(--danger)', marginTop: 8 }}>{t('agent.not_ready')}</p>}
          {estimate > quota.remaining && <p style={{ fontSize: 12, color: 'var(--warning)', marginTop: 8 }}>{t('agent.quota_short')}</p>}
        </section>

        <section className="card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 18, flexWrap: 'wrap' }}>
            <h3 className="section-title" style={{ margin: 0 }}>{running ? t('agent.current_run') : t('agent.last_run')}</h3>
            {latest && <span className={`badge ${RUN_BADGE[latest.status] || 'badge-gray'}`}>{t(`agent.run_${latest.status}`)}</span>}
            {latest && <span className="num" style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 'auto' }}>{fmtTime(latest.created_at)}</span>}
          </div>
          {latest ? <RunSteps run={latest} t={t} /> : <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>{t('agent.no_runs')}</p>}
          {latest && !running && latest.steps.some(s => s.key === 'send' && s.status === 'waiting') && (
            <a href="#/outreach" className="btn btn-secondary btn-sm" style={{ marginTop: 16 }}>{t('agent.go_outreach')}</a>
          )}
        </section>
      </div>

      {outreach?.items && <Funnel items={outreach.items} t={t} />}
      <DispatchPanel data={data.dispatch} reload={load}/>

      {runs.length > 0 && (
        <section className="card" style={{ marginBottom: 24 }}>
          <h3 className="section-title" style={{ marginBottom: 14 }}>{t('agent.history')}</h3>
          <div className="table-container">
            <table>
              <thead>
                <tr>
                  <th>{t('agent.col_time')}</th>
                  <th>{t('agent.col_trigger')}</th>
                  <th>{t('agent.market')}</th>
                  <th>{t('agent.col_status')}</th>
                  <th>{t('agent.col_new')}</th>
                  <th>{t('agent.col_email')}</th>
                  <th>{t('agent.col_drafted')}</th>
                  <th>{t('agent.col_queued')}</th>
                </tr>
              </thead>
              <tbody>
                {runs.map(r => {
                  const n = (k) => r.steps.find(s => s.key === k)?.count ?? '-';
                  const trial = r.steps.find(s => s.key === 'plan')?.detail?.adjacent;
                  return (
                    <tr key={r.id}>
                      <td className="num" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>{fmtTime(r.created_at)}</td>
                      <td><span className={`badge ${r.trigger === 'scheduled' ? 'badge-blue' : 'badge-gray'}`}>{t(`agent.trigger_${r.trigger || 'manual'}`)}</span></td>
                      <td style={{ fontSize: 13 }}>{t(`outreach.country_${r.market || 'PK'}`)}</td>
                      <td>
                        <span className={`badge ${RUN_BADGE[r.status] || 'badge-gray'}`} style={{ whiteSpace: 'nowrap' }}>{t(`agent.run_${r.status}`)}</span>
                        {trial && r.id !== latest?.id && (
                          <details style={{ maxWidth: 380, whiteSpace: 'normal' }}>
                            <summary style={{ cursor: 'pointer' }}>{t('agent.adjacent_title')}</summary>
                            <AdjacentTrial trial={trial} t={t} />
                          </details>
                        )}
                        {r.error && <div style={{ fontSize: 11, color: 'var(--danger)', marginTop: 4 }}>{r.error}</div>}
                        {r.can_resume && <button className="btn btn-secondary btn-sm" disabled={!!running||busy}
                          onClick={()=>resume(r.id)}>{lang==='zh'?'自检并继续任务':'Check and resume'}</button>}
                        {r.recovery?.state==='checked' && <div style={{fontSize:12}}>
                          {lang==='zh'?'恢复自检':'Recovery check'} · {lang==='zh'?'确认已发':'Confirmed sent'} {r.recovery.confirmed}
                          {' · '}{lang==='zh'?'发送待确认':'Unconfirmed'} {r.recovery.pending}
                        </div>}
                      </td>
                      <td>{n('search')}</td>
                      <td>{n('contacts')}</td>
                      <td>{n('draft')}</td>
                      <td>{n('send')}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
