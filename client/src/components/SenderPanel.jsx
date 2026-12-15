import React, { useState } from 'react';
import { api } from '../api/client';
import { useToast } from './Toast';
import { MARKETS, autoSendText } from '../utils/kolStage';

// Sending Gmails. Each country sends only from the Gmail assigned to it, and
// a Gmail belongs to one country: a country without one keeps its emails as
// drafts instead of borrowing another country's account.
export default function SenderPanel({ data, t, onChanged }) {
  const toast = useToast();
  const { env_sender: envSender, mailboxes = [], settings, stats, market_senders: marketSenders = {} } = data;
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ email: '', app_password: '', from_name: '' });
  const [busy, setBusy] = useState(null);

  async function run(key, fn) {
    setBusy(key);
    try { await fn(); } catch (e) { toast.error(e.code === 'SENDER_TAKEN' ? t('outreach.by_market_taken_error') : e.code === 'DEMO_NO_MAILBOX' ? t('outreach.demo_no_mailbox') : e.message); }
    setBusy(null);
  }
  const addGmail = () => run('add', async () => {
    const r = await api.addOutreachGmail(form);
    toast.success(t('outreach.sender_added_assign', { email: r.from }));
    setForm({ email: '', app_password: '', from_name: '' });
    setAdding(false);
    await onChanged();
  });
  const remove = (m) => run(`del-${m.id}`, async () => {
    if (!window.confirm(t('outreach.sender_delete_confirm', { email: m.from_email }))) return;
    await api.deleteMailbox(m.id);
    await onChanged();
  });
  const sendTest = (key) => run(`test-${key}`, async () => {
    try {
      const r = await api.testOutreachSender(key);
      toast.success(t('outreach.test_sent', { email: r.to }));
    } finally {
      await onChanged();
    }
  });
  // '' = this country has no Gmail (it does not send); 'env' = the Gmail in
  // .env; else a mailbox id.
  const setMarketSender = (market, value) => run(`market-${market}`, async () => {
    const r = await api.saveOutreachSettings({ sender_by_market: { [market]: value || null } });
    toast.success(r.replanned
      ? t('outreach.by_market_saved_replanned', { count: r.replanned })
      : t('outreach.by_market_saved'));
    await onChanged();
  });
  const retryFailed = () => run('retry', async () => {
    const r = await api.retryFailedOutreach();
    toast.success(t('outreach.retry_toast', { count: r.scheduled }));
    await onChanged();
  });

  const pins = settings.sender_by_market || {};
  const marketsOf = (key) => MARKETS.filter(m => pins[m] === key);
  const marketNames = (list) => list.map(m => t(`outreach.country_${m}`)).join('、');

  // Every Gmail we could send from: the one in .env, then saved mailboxes.
  const gmails = [];
  if (envSender?.configured) gmails.push({ key: 'env', email: envSender.from, env: true, ok: true });
  for (const m of mailboxes) gmails.push({ key: m.id, email: m.from_email, mailbox: m, ok: m.status === 'active' });
  const anySender = MARKETS.some(m => marketSenders[m]?.configured);

  return (
    <section className="card" style={{ marginBottom: 16, borderColor: anySender ? undefined : 'var(--warning)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <h3 className="section-title" style={{ margin: 0 }}>{t('outreach.sender_title')}</h3>
        <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          {t('outreach.sender_line_per_gmail', { cap: settings.daily_cap })}
          {' · '}
          {autoSendText(settings, t)}
        </span>
      </div>

      {gmails.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
          {gmails.map(g => {
            const used = marketsOf(g.key);
            return (
              <div key={g.key} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '6px 10px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-card-hover)' }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>{g.email}</span>
                {g.env && <span className="badge badge-gray">{t('outreach.sender_env_tag')}</span>}
                {used.length
                  ? <span className="badge badge-purple">{t('outreach.sender_for', { markets: marketNames(used) })}</span>
                  : <span className="badge badge-gray">{t('outreach.sender_unassigned')}</span>}
                {g.mailbox?.status === 'error' && <span className="badge badge-red">{t('outreach.sender_error')}</span>}
                {g.mailbox?.last_error && <span style={{ fontSize: 11, color: 'var(--danger)' }}>{g.mailbox.last_error.slice(0, 120)}</span>}
                <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => sendTest(g.key)}>
                    {busy === `test-${g.key}` ? t('common.loading') : t('outreach.test_btn')}
                  </button>
                  {g.mailbox && (
                    <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => remove(g.mailbox)}>
                      {t('common.delete')}
                    </button>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <p style={{ fontSize: 13, color: 'var(--warning)', margin: '0 0 10px' }}>{t('outreach.no_sender_title')}</p>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAdding(a => !a)} aria-expanded={adding}>
          {t('outreach.sender_add')}
        </button>
        {stats.failed > 0 && anySender && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={retryFailed}>
            {t('outreach.retry_btn_country', { count: stats.failed })}
          </button>
        )}
      </div>

      <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
        <h4 style={{ fontSize: 14, margin: '0 0 4px' }}>{t('outreach.by_market_title')}</h4>
        <p className="section-hint">{t('outreach.by_market_hint', { cap: settings.daily_cap, batch: settings.batch_size })}</p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
          {MARKETS.map(m => {
            const pinned = pins[m] || '';
            const known = !pinned || gmails.some(g => g.key === pinned);
            const ms = marketSenders[m];
            return (
              <div className="form-group" style={{ margin: 0 }} key={m}>
                <label className="form-label" htmlFor={`sender-market-${m}`}>{t(`outreach.country_${m}`)}</label>
                <select
                  id={`sender-market-${m}`}
                  className="form-input"
                  value={pinned}
                  disabled={!!busy}
                  onChange={e => setMarketSender(m, e.target.value)}
                  style={{ borderColor: pinned ? undefined : 'var(--warning)' }}
                >
                  <option value="">{t('outreach.by_market_unset')}</option>
                  {gmails.map(g => {
                    // A Gmail sends for one country only.
                    const other = marketsOf(g.key).filter(x => x !== m);
                    const label = other.length
                      ? t('outreach.by_market_taken', { email: g.email, market: marketNames(other) })
                      : `${g.email}${g.env ? ` · ${t('outreach.sender_env_tag')}` : ''}${g.ok ? '' : ` · ${t('outreach.sender_error')}`}`;
                    return <option key={g.key} value={g.key} disabled={other.length > 0}>{label}</option>;
                  })}
                  {!known && <option value={pinned}>{t('outreach.by_market_missing')}</option>}
                </select>
                {!pinned ? (
                  <p style={{ fontSize: 12, color: 'var(--warning)', margin: '4px 0 0' }}>{t('outreach.by_market_unset_note')}</p>
                ) : ms && !ms.configured ? (
                  <p style={{ fontSize: 12, color: 'var(--warning)', margin: '4px 0 0' }}>{t('outreach.by_market_unusable')}</p>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>

      {(adding || gmails.length === 0) && (
        <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
          <p className="section-hint">{t('outreach.sender_add_hint')}</p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
            <div className="form-group" style={{ margin: 0 }}>
              <label className="form-label" htmlFor="gm-email">{t('outreach.sender_email')}</label>
              <input id="gm-email" className="form-input" type="email" autoComplete="off" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} />
            </div>
            <div className="form-group" style={{ margin: 0 }}>
              <label className="form-label" htmlFor="gm-pass">{t('outreach.sender_app_password')}</label>
              <input id="gm-pass" className="form-input" type="password" autoComplete="new-password" value={form.app_password} onChange={e => setForm(f => ({ ...f, app_password: e.target.value }))} />
            </div>
            <div className="form-group" style={{ margin: 0 }}>
              <label className="form-label" htmlFor="gm-name">{t('outreach.sender_from_name')}</label>
              <input id="gm-name" className="form-input" value={form.from_name} onChange={e => setForm(f => ({ ...f, from_name: e.target.value }))} />
            </div>
          </div>
          <button type="button" className="btn btn-secondary" style={{ marginTop: 10 }} disabled={!form.email || !form.app_password || busy === 'add'} onClick={addGmail}>
            {busy === 'add' ? t('outreach.sender_checking') : t('outreach.sender_save')}
          </button>
        </div>
      )}
    </section>
  );
}
