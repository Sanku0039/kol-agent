// Analytics: what each agent run produced and what it cost, emails sent and
// replies per day, AI spend per day and by purpose, YouTube quota per day.
import React, { useEffect, useState } from 'react';
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, ReferenceLine,
} from 'recharts';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import ErrorCard from '../components/ErrorCard';
import ReplySources from '../components/ReplySources';
import { token, tooltipStyle } from '../utils/chartTokens';
import { countryKey } from '../utils/kolStage';

const RANGES = [14, 30, 90];
const RUN_BADGE = { done: 'badge-green', running: 'badge-purple', error: 'badge-red', stopped: 'badge-gray' };
const PURPOSES = ['score', 'draft', 'reply', 'translate'];

const usd = (n) => {
  const v = Number(n) || 0;
  if (!v) return '$0';
  return `$${v.toFixed(v < 1 ? 3 : 2)}`;
};
const mmdd = (d) => String(d).slice(5);
const when = (v) => (v ? new Date(v).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-');

function Chart({ height, children }) {
  return <div style={{ width: '100%', height }}><ResponsiveContainer>{children}</ResponsiveContainer></div>;
}

const axis = { stroke: token('--text-muted'), fontSize: 11, tickLine: false };

export default function AnalyticsPage() {
  const { t } = useI18n();
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);

  async function load(d) {
    try {
      setData(await api.getAnalytics(d));
      setLoadError(null);
    } catch (e) {
      setLoadError(e);
    }
  }
  useEffect(() => { load(days); }, [days]);

  if (loadError && !data) return <div className="page-container"><ErrorCard error={loadError} onRetry={() => load(days)} /></div>;
  if (!data) return <div className="page-container"><p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p></div>;

  const { totals, runs, daily, quota, quota_limit: quotaLimit, llm } = data;
  const sent = daily.reduce((a, d) => a + d.sent, 0);
  const replied = daily.reduce((a, d) => a + d.replied, 0);
  const kpis = [
    ['runs', totals.runs],
    ['new_creators', totals.new_creators, 'hero'],
    ['with_email', totals.with_email],
    ['drafted', totals.drafted],
    ['cost', usd(llm.total_cost_usd), 'highlight',
      totals.with_email ? t('agent_stats.per_email_creator', { cost: usd(totals.cost_usd / totals.with_email) }) : null],
    ['quota', totals.quota],
  ];
  const purposeLabel = (p) => t(`agent_stats.purpose_${PURPOSES.includes(p) ? p : 'other'}`);

  return (
    <div className="page-container fade-in">
      <div className="page-header" style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <h2>{t('agent_stats.title')}</h2>
          <p>{t('agent_stats.subtitle')}</p>
        </div>
        <div className="form-group" style={{ margin: 0 }}>
          <label className="form-label" htmlFor="analytics-range">{t('agent_stats.range')}</label>
          <select id="analytics-range" className="form-input" value={days} onChange={e => setDays(Number(e.target.value))}>
            {RANGES.map(r => <option key={r} value={r}>{t('agent_stats.range_days', { days: r })}</option>)}
          </select>
        </div>
      </div>

      <div className="kpi-grid">
        {kpis.map(([k, v, tone, sub]) => (
          <div key={k} className={`kpi ${tone || ''}`}>
            <div className="kpi-label">{t(`agent_stats.card_${k}`)}</div>
            <div className="kpi-value">{typeof v === 'number' ? v.toLocaleString('en-US') : v}</div>
            {sub && <div className="kpi-sub">{sub}</div>}
          </div>
        ))}
      </div>

      <section className="card" style={{ marginBottom: 16 }}>
        <h3 className="section-title">{t('agent_stats.trend_title')}</h3>
        <p className="section-hint">
          {t('agent_stats.trend_hint', { sent, replied, rate: sent ? `${Math.round((replied / sent) * 100)}%` : '-' })}
        </p>
        <ReplySources sources={data.reply_sources} t={t} />
        <Chart height={240}>
          <LineChart data={daily.map(d => ({ ...d, day: mmdd(d.day) }))} margin={{ left: 0, right: 16 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={token('--border')} vertical={false} />
            <XAxis dataKey="day" {...axis} minTickGap={16} />
            <YAxis allowDecimals={false} {...axis} width={32} />
            <Tooltip contentStyle={tooltipStyle} />
            <Legend wrapperStyle={{ fontSize: 12 }} />
            <Line type="monotone" dataKey="sent" name={t('agent_stats.series_sent')} stroke={token('--chart-1')} dot={false} strokeWidth={2} />
            <Line type="monotone" dataKey="replied" name={t('agent_stats.series_replied')} stroke={token('--chart-2')} dot={false} strokeWidth={2} />
            <Line type="monotone" dataKey="willing" name={t('agent_stats.series_willing')} stroke={token('--chart-3')} dot={false} strokeWidth={2} />
          </LineChart>
        </Chart>
      </section>

      <div className="grid-2" style={{ marginBottom: 16 }}>
        <section className="card">
          <h3 className="section-title">{t('agent_stats.llm_title')}</h3>
          <p className="section-hint">{t('agent_stats.llm_hint', { total: usd(llm.total_cost_usd), calls: llm.total_calls })}</p>
          {llm.daily.length === 0 ? (
            <p className="empty-note">{t('agent_stats.llm_empty')}</p>
          ) : (
            <>
              <Chart height={180}>
                <BarChart data={llm.daily.map(d => ({ day: mmdd(d.day), cost: Number(d.cost_usd.toFixed(4)) }))} margin={{ left: 0, right: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={token('--border')} vertical={false} />
                  <XAxis dataKey="day" {...axis} />
                  <YAxis {...axis} width={44} tickFormatter={v => `$${v}`} />
                  <Tooltip contentStyle={tooltipStyle} formatter={v => usd(v)} />
                  <Bar dataKey="cost" name={t('agent_stats.card_cost')} fill={token('--chart-2')} radius={[4, 4, 0, 0]} />
                </BarChart>
              </Chart>
              <table className="mini-table" style={{ marginTop: 12 }}>
                <tbody>
                  {llm.by_purpose.map(p => (
                    <tr key={p.purpose}>
                      <td>{purposeLabel(p.purpose)}</td>
                      <td className="num">{p.calls}</td>
                      <td className="num">{usd(p.cost_usd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </section>

        <section className="card">
          <h3 className="section-title">{t('agent_stats.quota_title')}</h3>
          <p className="section-hint">{t('agent_stats.quota_hint', { limit: quotaLimit })}</p>
          {quota.length === 0 ? (
            <p className="empty-note">{t('agent_stats.quota_empty')}</p>
          ) : (
            <Chart height={200}>
              <BarChart data={quota.map(q => ({ day: mmdd(q.day), used: q.used }))} margin={{ left: 0, right: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={token('--border')} vertical={false} />
                <XAxis dataKey="day" {...axis} />
                <YAxis {...axis} width={44} />
                <Tooltip contentStyle={tooltipStyle} />
                <ReferenceLine y={quotaLimit} stroke={token('--saffron')} strokeDasharray="4 4" />
                <Bar dataKey="used" name={t('agent_stats.series_quota')} fill={token('--chart-3')} radius={[4, 4, 0, 0]} />
              </BarChart>
            </Chart>
          )}
        </section>
      </div>

      <section className="card">
        <h3 className="section-title">{t('agent_stats.runs_title', { count: runs.length })}</h3>
        {runs.length === 0 ? (
          <p className="empty-note">{t('agent_stats.runs_empty')}</p>
        ) : (
          <div className="table-container">
            <table>
              <thead>
                <tr>
                  <th>{t('agent.col_time')}</th>
                  <th>{t('agent.col_trigger')}</th>
                  <th>{t('agent_stats.col_market')}</th>
                  <th>{t('agent_stats.col_status')}</th>
                  <th className="num">{t('agent_stats.col_found')}</th>
                  <th className="num">{t('agent_stats.col_new')}</th>
                  <th className="num">{t('agent_stats.col_with_email')}</th>
                  <th className="num">P1</th>
                  <th className="num">{t('agent_stats.col_drafted')}</th>
                  <th className="num">{t('agent_stats.col_queued')}</th>
                  <th className="num">{t('agent_stats.col_quota')}</th>
                  <th className="num">{t('agent_stats.col_cost')}</th>
                </tr>
              </thead>
              <tbody>
                {runs.map(r => (
                  <tr key={r.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>{when(r.created_at)}</td>
                    <td>{t(r.trigger === 'scheduled' ? 'agent.trigger_scheduled' : 'agent.trigger_manual')}</td>
                    <td>{t(`outreach.country_${countryKey(r.market)}`)}</td>
                    <td><span className={`badge ${RUN_BADGE[r.status] || 'badge-gray'}`}>{t(`agent.run_${r.status}`)}</span></td>
                    <td className="num">{r.found ?? '-'}</td>
                    <td className="num">{r.new_creators}</td>
                    <td className="num">{r.with_email}</td>
                    <td className="num">{r.p1}</td>
                    <td className="num">{r.drafted}</td>
                    <td className="num">{r.queued}</td>
                    <td className="num">{r.quota}</td>
                    <td className="num">{usd(r.cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
