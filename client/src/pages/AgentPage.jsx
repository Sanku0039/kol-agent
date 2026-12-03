import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { useToast } from '../components/Toast';
import { useI18n } from '../i18n';
import { Funnel } from './OutreachPage';
import { funnelOf } from '../utils/kolStage';

const STEP_BADGE = {
  pending: 'badge-gray', running: 'badge-purple', done: 'badge-green',
  waiting: 'badge-orange', error: 'badge-red', skipped: 'badge-gray',
};
const RUN_BADGE = { running: 'badge-purple', done: 'badge-green', error: 'badge-red', stopped: 'badge-gray' };

function fmtTime(v) {
  if (!v) return '-';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
const usd = (v) => `$${Number(v || 0).toFixed(3)}`;

// One line per step, in plain words, from the numbers the server logged.
function stepText(step, t) {
  const d = step.detail || {};
  if (step.status === 'error') return step.error;
  if (step.status === 'pending' || step.status === 'skipped' || !step.detail) return null;
  switch (step.key) {
    case 'search':
      return step.count === 0
        ? t('agent.search_none', { found: d.found, duplicates: d.duplicates })
        : t('agent.search_text', { found: d.found, duplicates: d.duplicates, count: step.count, quota: d.quota_used })
          + (d.over_limit ? t('agent.search_over', { n: d.over_limit }) : '');
    case 'contacts':
      return t('agent.contacts_text', { checked: d.checked, email: d.with_email, other: d.other_only, none: d.none });
    case 'score':
      return t('agent.score_text', { p1: d.P1 || 0, p2: d.P2 || 0, p3: d.P3 || 0, cost: usd(d.cost_usd) });
    case 'draft':
      return d.reason === 'no_email'
        ? t('agent.draft_no_email')
        : t('agent.draft_text', { drafted: d.drafted, flagged: d.flagged, cost: usd(d.cost_usd) });
    case 'send':
      return t('agent.send_text', { queued: d.queued, waiting: d.waiting })
        + (d.reason ? ` ${t(`agent.reason_${d.reason}`)}` : '');
    default:
      return null;
  }
}

// The five steps of a run as a vertical timeline; the dot's colour is the
// step's status (done / running / waiting for you / error).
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
export default function AgentPage() {
  const { t } = useI18n();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [outreach, setOutreach] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const pollRef = useRef(null);

  async function load() {
    try {
      const [d, o] = await Promise.all([api.getAgentOverview(), api.getOutreachOverview().catch(() => null)]);
      setData(d);
      setOutreach(o);
      setForm(f => f || { market: d.settings.market, keywords: d.settings.keywords.join('\n'), max_new: d.settings.max_new });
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

  const { settings, quota, ready, running, runs } = data;
  const keywords = form.keywords.split('\n').map(k => k.trim()).filter(Boolean);
  const estimate = keywords.length * 100 + 60;
  const dirty = form.market !== settings.market || form.keywords.trim() !== settings.keywords.join('\n') || Number(form.max_new) !== settings.max_new;
  const latest = running || runs[0] || null;
  const notReady = !ready.youtube || !ready.llm;

  async function saveSettings(patch) {
    try {
      const s = await api.saveAgentSettings(patch);
      setData(d => ({ ...d, settings: s }));
      setForm({ market: s.market, keywords: s.keywords.join('\n'), max_new: s.max_new });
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
      if (dirty && !(await saveSettings({ market: form.market, keywords, max_new: Number(form.max_new) }))) { setBusy(false); return; }
      await api.startAgentRun();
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
              disabled={!!running}
              onChange={e => {
                const m = e.target.value;
                setForm(f => ({ ...f, market: m, keywords: (data.default_keywords[m] || []).join('\n') }));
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
              {t('agent.keywords_hint', { count: keywords.length, quota: estimate, left: quota.remaining })}
            </p>
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="agent-max">{t('agent.max_new')}</label>
            <input id="agent-max" className="form-input" type="number" min="5" max="100" disabled={!!running} value={form.max_new} onChange={e => setForm(f => ({ ...f, max_new: e.target.value }))} style={{ maxWidth: 120 }} />
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t('agent.max_new_hint')}</p>
          </div>
          <div className="form-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              <input type="checkbox" checked={settings.schedule_enabled} onChange={e => saveSettings({ schedule_enabled: e.target.checked })} />
              {t('agent.schedule')}
            </label>
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t('agent.schedule_hint')}</p>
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
              <button type="button" className="btn btn-secondary" onClick={() => saveSettings({ market: form.market, keywords, max_new: Number(form.max_new) })}>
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
                  return (
                    <tr key={r.id}>
                      <td className="num" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>{fmtTime(r.created_at)}</td>
                      <td><span className={`badge ${r.trigger === 'scheduled' ? 'badge-blue' : 'badge-gray'}`}>{t(`agent.trigger_${r.trigger || 'manual'}`)}</span></td>
                      <td style={{ fontSize: 13 }}>{t(`outreach.country_${r.market || 'PK'}`)}</td>
                      <td>
                        <span className={`badge ${RUN_BADGE[r.status] || 'badge-gray'}`} style={{ whiteSpace: 'nowrap' }}>{t(`agent.run_${r.status}`)}</span>
                        {r.error && <div style={{ fontSize: 11, color: 'var(--danger)', marginTop: 4 }}>{r.error}</div>}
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
