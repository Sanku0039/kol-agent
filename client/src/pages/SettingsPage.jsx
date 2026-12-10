import React, { useEffect, useState } from 'react';
import { api } from '../api/client';
import { useToast } from '../components/Toast';
import ErrorCard from '../components/ErrorCard';
import SenderPanel from '../components/SenderPanel';
import { useI18n } from '../i18n';

// The facts the AI writes the first email from. Order = order on screen.
const BRIEF_FIELDS = ['app_name', 'product', 'payout', 'payout_in', 'payout_bd', 'ask', 'contact_whatsapp', 'contact_telegram', 'sender_name', 'sender_title'];
const MARKETS = ['PK', 'IN', 'BD'];
const CONTACT_FIELDS = ['sender_name', 'sender_title', 'contact_whatsapp', 'contact_telegram', 'from_name'];
const NO_CONTACT = Object.fromEntries(CONTACT_FIELDS.map(f => [f, '']));

// Who signs the emails of each country. A country without its own contact
// uses the default one above; its own is used as a whole, blanks included.
function MarketContacts({ settings, saving, onSave, t }) {
  const [contacts, setContacts] = useState(settings.contacts_by_market);
  const set = (m, f, v) => setContacts(c => ({ ...c, [m]: { ...c[m], [f]: v } }));
  return (
    <section className="card" style={{ marginBottom: 16 }}>
      <h3 className="section-title">{t('settings_page.contacts_title')}</h3>
      <p className="section-hint">{t('settings_page.contacts_hint')}</p>
      {MARKETS.map(m => (
        <fieldset key={m} className="form-group" style={{ border: 0, padding: 0, margin: '0 0 16px' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={!!contacts[m]} onChange={e => setContacts(c => ({ ...c, [m]: e.target.checked ? { ...NO_CONTACT } : null }))} />
            {t('settings_page.contacts_own', { market: t(`outreach.country_${m}`) })}
          </label>
          {contacts[m] && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12, marginTop: 8 }}>
              {CONTACT_FIELDS.map(f => (
                <div key={f}>
                  <label className="form-label" htmlFor={`contact-${m}-${f}`}>{t(`settings_page.contact_${f}`)}</label>
                  <input id={`contact-${m}-${f}`} className="form-input" value={contacts[m][f] || ''} onChange={e => set(m, f, e.target.value)} />
                </div>
              ))}
            </div>
          )}
        </fieldset>
      ))}
      <button type="button" className="btn btn-primary" disabled={saving === 'contacts'} onClick={() => onSave('contacts', { contacts_by_market: contacts })}>
        {saving === 'contacts' ? t('common.loading') : t('common.save')}
      </button>
    </section>
  );
}

// Yes / no for what the server has in .env. The values never leave the server.
function ServerStatus({ t }) {
  const [st, setSt] = useState(null);
  useEffect(() => { api.getSettingsStatus().then(setSt).catch(() => setSt(null)); }, []);
  if (!st) return null;
  const rows = [
    [t('settings_page.status_youtube'), st.youtube],
    [t('settings_page.status_llm', { model: st.llm_model }), st.llm],
    [t('settings_page.status_encryption'), st.encryption],
  ];
  return (
    <section className="card" style={{ marginBottom: 16 }}>
      <h3 className="section-title">{t('settings_page.status_title')}</h3>
      <p className="section-hint">{t('settings_page.status_hint')}</p>
      <table className="mini-table">
        <tbody>
          {rows.map(([label, ok]) => (
            <tr key={label}>
              <td>{label}</td>
              <td className="num"><span className={`badge ${ok ? 'badge-green' : 'badge-red'}`}>{t(ok ? 'common.configured' : 'common.missing')}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
      {st.email_dry_run && <p className="section-hint" style={{ margin: '10px 0 0', color: 'var(--warning)' }}>{t('settings_page.status_dry_run')}</p>}
    </section>
  );
}

// Everything the agent and the outreach page share: which Gmail sends, what
// the email says, and the sending rules. Split out of the outreach page so
// that page is only drafts, sending and replies.
export default function SettingsPage() {
  const { t } = useI18n();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [brief, setBrief] = useState(null);
  const [cap, setCap] = useState('');
  const [batchSize, setBatchSize] = useState('');
  const [saving, setSaving] = useState(null);

  async function load() {
    try {
      const d = await api.getOutreachOverview();
      setData(d);
      setLoadError(null);
      return d;
    } catch (e) {
      setLoadError(e);
      return null;
    }
  }

  useEffect(() => {
    load().then(d => {
      if (!d) return;
      setBrief(d.settings.brief);
      setCap(String(d.settings.daily_cap));
      setBatchSize(String(d.settings.batch_size));
    });
  }, []);

  async function save(key, patch) {
    setSaving(key);
    try {
      const s = await api.saveOutreachSettings(patch);
      setData(d => ({ ...d, settings: s }));
      toast.success(t('outreach.settings_saved'));
    } catch (e) {
      toast.error(e.message);
    }
    setSaving(null);
  }

  if (loadError && !data) {
    return <div className="page-container"><ErrorCard error={loadError} onRetry={load} /></div>;
  }
  if (!data || !brief) {
    return <div className="page-container"><p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p></div>;
  }

  const { settings } = data;
  const liveMarkets = settings.send_markets || MARKETS;
  const toggleMarket = (m, on) =>
    save('markets', { send_markets: on ? [...new Set([...liveMarkets, m])] : liveMarkets.filter(x => x !== m) });

  return (
    <div className="page-container fade-in" style={{ maxWidth: 820 }}>
      <div className="page-header">
        <h2>{t('settings_page.title')}</h2>
        <p>{t('settings_page.subtitle')}</p>
      </div>

      <ServerStatus t={t} />

      <SenderPanel data={data} t={t} onChanged={load} />

      <section className="card" style={{ marginBottom: 16 }}>
        <h3 className="section-title">{t('settings_page.brief_title')}</h3>
        <p className="section-hint">{t('outreach.settings_hint')}</p>
        {BRIEF_FIELDS.map(f => (
          <div className="form-group" key={f}>
            <label className="form-label" htmlFor={`brief-${f}`}>{t(`outreach.brief_${f}`)}</label>
            <input id={`brief-${f}`} className="form-input" value={brief[f] || ''} onChange={e => setBrief(b => ({ ...b, [f]: e.target.value }))} />
            {(f === 'payout_in' || f === 'payout_bd') && <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t(`outreach.brief_${f}_hint`)}</p>}
          </div>
        ))}
        <button type="button" className="btn btn-primary" disabled={saving === 'brief'} onClick={() => save('brief', { brief })}>
          {saving === 'brief' ? t('common.loading') : t('common.save')}
        </button>
      </section>

      <MarketContacts settings={settings} saving={saving} onSave={save} t={t} />

      <section className="card" style={{ marginBottom: 16 }}>
        <h3 className="section-title" style={{ marginBottom: 14 }}>{t('settings_page.sending_title')}</h3>

        <fieldset className="form-group" style={{ border: 0, padding: 0, margin: '0 0 16px' }}>
          <legend className="form-label">{t('settings_page.markets')}</legend>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            {MARKETS.map(m => (
              <label key={m} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input type="checkbox" checked={liveMarkets.includes(m)} disabled={saving === 'markets'} onChange={e => toggleMarket(m, e.target.checked)} />
                {t(`outreach.country_${m}`)}
              </label>
            ))}
          </div>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t('settings_page.markets_hint')}</p>
        </fieldset>

        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
          <div className="form-group" style={{ minWidth: 200, flex: 1 }}>
            <label className="form-label" htmlFor="settings-cap">{t('outreach.daily_cap')}</label>
            <input id="settings-cap" className="form-input" type="number" min="1" max="200" value={cap} onChange={e => setCap(e.target.value)} style={{ maxWidth: 120 }} />
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t('outreach.daily_cap_hint')}</p>
          </div>
          <div className="form-group" style={{ minWidth: 200, flex: 1 }}>
            <label className="form-label" htmlFor="settings-batch">{t('outreach.batch_size')}</label>
            <input id="settings-batch" className="form-input" type="number" min="1" max="50" value={batchSize} onChange={e => setBatchSize(e.target.value)} style={{ maxWidth: 120 }} />
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{t('outreach.batch_size_hint')}</p>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={saving === 'limits'}
          onClick={() => save('limits', { daily_cap: parseInt(cap, 10) || 40, batch_size: parseInt(batchSize, 10) || 5 })}
        >
          {saving === 'limits' ? t('common.loading') : t('common.save')}
        </button>

        <div className="form-group" style={{ marginTop: 16, marginBottom: 0 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, marginBottom: 8 }}>
            <input type="checkbox" checked={!!settings.require_review} disabled={saving === 'review'} onChange={e => save('review', { require_review: e.target.checked })} />
            {t('settings_page.require_review')}
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={!!settings.auto_send} disabled={saving === 'auto'} onChange={e => save('auto', { auto_send: e.target.checked })} />
            {t('outreach.auto_toggle')}
          </label>
        </div>
      </section>
    </div>
  );
}
