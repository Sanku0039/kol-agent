// ROI: cost per user of every deal against the fixed ¥20 line (DealResults),
// then how far creators get from "found" to "cooperated", split by the AI
// priority, which is how the scoring gets checked against reality.
import React, { useEffect, useMemo, useState } from 'react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import ErrorCard from '../components/ErrorCard';
import ReplySources from '../components/ReplySources';
import DealResults from '../components/DealResults';
import { token, tooltipStyle } from '../utils/chartTokens';
import { MARKETS, TIERS, marketOf, funnelOf } from '../utils/kolStage';

const STEPS = ['found', 'reachable', 'sent', 'replied', 'willing', 'contacted', 'cooperated'];
const share = (n, of) => (of ? `${Math.round((n / of) * 100)}%` : '-');

function FunnelByTier({ items, t }) {
  const groups = [...TIERS.map(p => ({ label: p, list: items.filter(i => i.priority === p) })), { label: t('roi_agent.total'), list: items, total: true }];
  return (
    <div className="table-container">
      <table>
        <thead>
          <tr>
            <th>{t('roi_agent.col_tier')}</th>
            {STEPS.map(s => <th key={s} className="num">{t(`roi_agent.step_${s}`)}</th>)}
          </tr>
        </thead>
        <tbody>
          {groups.map(g => {
            const f = funnelOf(g.list);
            return (
              <tr key={g.label} style={g.total ? { fontWeight: 700 } : undefined}>
                <td>{g.label}</td>
                {STEPS.map(s => (
                  <td key={s} className="num">
                    {f[s]}
                    {f[s] > 0 && ['replied', 'willing', 'contacted', 'cooperated'].includes(s) && (
                      <span style={{ color: 'var(--text-muted)', fontSize: 12, fontWeight: 400 }}> {share(f[s], f.sent)}</span>
                    )}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function RoiPage() {
  const { t } = useI18n();
  const [items, setItems] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [sources, setSources] = useState(null);
  const [market, setMarket] = useState('all');

  async function load() {
    try {
      const ov = await api.getOutreachOverview();
      setItems(ov.items || []);
      setSources(ov.reply_sources || null);
      setLoadError(null);
    } catch (e) {
      setLoadError(e);
    }
  }
  useEffect(() => { load(); }, []);

  const inMarket = useMemo(() => (items || []).filter(i => market === 'all' || marketOf(i.country) === market), [items, market]);

  if (loadError && !items) return <div className="page-container"><ErrorCard error={loadError} onRetry={load} /></div>;
  if (!items) return <div className="page-container"><p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p></div>;

  const funnel = funnelOf(inMarket);
  const bars = STEPS.map(s => ({ name: t(`roi_agent.step_${s}`), value: funnel[s], fill: token(s === 'cooperated' ? '--chart-2' : '--chart-1') }));

  return (
    <div className="page-container fade-in">
      <div className="page-header">
        <h2>{t('roi_agent.title')}</h2>
        <p>{t('roi_agent.subtitle_now')}</p>
      </div>

      <div role="tablist" aria-label={t('creators.market')} className="seg-tabs" style={{ marginBottom: 16 }}>
        {['all', ...MARKETS].map(m => (
          <button key={m} type="button" role="tab" className="seg-tab" aria-selected={market === m} onClick={() => setMarket(m)}>
            {m === 'all' ? t('creators.all') : t(`outreach.country_${m}`)}
          </button>
        ))}
      </div>

      <DealResults market={market} t={t} creators={items} />

      <section className="card" style={{ marginBottom: 16 }}>
        <h3 className="section-title">{t('roi_agent.funnel_title')}</h3>
        <p className="section-hint">{t('roi_agent.funnel_hint')}</p>
        <ReplySources sources={sources} t={t} />
        <div style={{ width: '100%', height: 260, marginBottom: 12 }}>
          <ResponsiveContainer>
            <BarChart data={bars} layout="vertical" margin={{ left: 16, right: 24 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={token('--border')} horizontal={false} />
              <XAxis type="number" allowDecimals={false} stroke={token('--text-muted')} fontSize={12} tickLine={false} />
              <YAxis type="category" dataKey="name" width={110} stroke={token('--text-muted')} fontSize={12} tickLine={false} axisLine={false} />
              <Tooltip cursor={{ fill: 'var(--bg-card-hover)' }} contentStyle={tooltipStyle} />
              <Bar dataKey="value" radius={[0, 6, 6, 0]} barSize={22}>
                {bars.map(b => <Cell key={b.name} fill={b.fill} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
        <FunnelByTier items={inMarket} t={t} />
      </section>
    </div>
  );
}
