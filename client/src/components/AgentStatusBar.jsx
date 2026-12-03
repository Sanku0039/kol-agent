import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api } from '../api/client';
import { useI18n } from '../i18n';

const POLL_MS = 60000;

// Header strip: the three things worth glancing at from any page — which
// Gmail is sending, how much of today's cap is used, and YouTube quota left.
// Refreshes on navigation and once a minute; a failed fetch keeps the last
// good numbers rather than flashing an error in the header.
export default function AgentStatusBar() {
  const { t } = useI18n();
  const location = useLocation();
  const [ov, setOv] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => api.getAgentOverview()
      .then(d => { if (!cancelled) setOv(d); })
      .catch(() => {});
    load();
    const id = setInterval(load, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [location.pathname]);

  if (!ov) return null;
  const { sender, today, quota, running } = ov;
  const capHit = today && today.sent >= today.daily_cap;

  return (
    <div className="global-header-stats" aria-label={t('header.status_label')}>
      {running && (
        <Link to="/agent" className="badge badge-purple" style={{ textDecoration: 'none' }}>{t('header.running')}</Link>
      )}
      {today?.senders?.length ? (
        // One entry per Gmail in use: which countries it sends for and how
        // much of its own daily cap is gone.
        today.senders.map(s => (
          <Link
            key={s.key}
            to="/settings"
            className="global-stat"
            title={s.from || ''}
            style={{ textDecoration: 'none', color: !s.configured || s.sent >= today.daily_cap ? 'var(--warning)' : 'var(--text-secondary)' }}
          >
            {t('header.sender_today', {
              markets: s.markets.map(m => t(`outreach.country_${m}`)).join('/'),
              from: (s.from || '-').split('@')[0],
              sent: s.sent,
              cap: today.daily_cap,
            })}
            {s.queued > 0 && <span style={{ color: 'var(--text-muted)' }}>{t('header.queued', { count: s.queued })}</span>}
          </Link>
        ))
      ) : !today?.no_sender?.length && (
        <Link to="/settings" className="global-stat" style={{ color: sender?.configured ? 'var(--text-secondary)' : 'var(--warning)', textDecoration: 'none' }}>
          {sender?.configured ? t('header.sender', { from: sender.from || '-' }) : t('header.no_sender')}
        </Link>
      )}
      {today?.no_sender?.length > 0 && (
        // Countries with no Gmail of their own do not send at all.
        <Link to="/settings" className="global-stat" style={{ textDecoration: 'none', color: 'var(--warning)' }}>
          {t('header.no_sender_markets', { markets: today.no_sender.map(m => t(`outreach.country_${m}`)).join('/') })}
        </Link>
      )}
      {today && !today.senders?.length && (
        <span className="global-stat" style={{ color: capHit ? 'var(--warning)' : undefined }}>
          {t('header.sent_today', { sent: today.sent, cap: today.daily_cap })}
          {today.queued > 0 && <span style={{ color: 'var(--text-muted)' }}>{t('header.queued', { count: today.queued })}</span>}
        </span>
      )}
      {quota && (
        <span className="global-stat">{t('header.quota', { left: quota.remaining, limit: quota.dailyLimit })}</span>
      )}
    </div>
  );
}
