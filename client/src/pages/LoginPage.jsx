// Left: what the agent does, in four steps. Right: the one login.
import React, { useEffect, useState } from 'react';
import { api, setToken } from '../api/client';
import { useI18n } from '../i18n';
import BrandIcon from '../components/BrandIcon';

export default function LoginPage({ onLoggedIn }) {
  const { t, lang, setLang } = useI18n();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [demo, setDemo] = useState(null);

  useEffect(() => {
    api.health().then(h => { if (h.demo_login) setDemo(h.demo_login); }).catch(() => {});
  }, []);

  async function signIn(e, creds = { email, password }) {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.login(creds.email, creds.password);
      setToken(r.token);
      await onLoggedIn();
    } catch (err) {
      setError(err.code === 'NOT_CONFIGURED' ? t('auth.not_configured') : err.code === 'BAD_LOGIN' ? t('auth.bad_login') : err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-layout">
      <section className="auth-brand">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ fontSize: 40 }}><BrandIcon /></span>
          <span style={{ font: '600 24px/1 var(--font-display)', color: '#fff' }}>KOL Agent</span>
        </div>
        <h1>{t('auth.brand_headline')}</h1>
        <ol className="auth-steps">
          {[1, 2, 3, 4].map(n => (
            <li key={n}><span className="n">{n}</span><span>{t(`auth.brand_step_${n}`)}</span></li>
          ))}
        </ol>
        <div className="auth-markets">{t('auth.brand_markets')}</div>
      </section>

      <section className="auth-panel">
        <form className="auth-card" onSubmit={signIn}>
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
            <h2 style={{ flex: 1 }}>{t('auth.title')}</h2>
            <label className="sr-only" htmlFor="login-lang">{t('common.language')}</label>
            <select id="login-lang" className="form-input" style={{ width: 'auto', padding: '4px 8px', fontSize: 13 }} value={lang} onChange={e => setLang(e.target.value)}>
              <option value="zh">中文</option>
              <option value="en">English</option>
            </select>
          </div>
          <p style={{ margin: '0 0 20px', color: 'var(--text-secondary)', fontSize: 13 }}>{t('auth.subtitle')}</p>

          {demo && (
            <div className="card" style={{ background: 'var(--saffron-bg)', border: 'none', padding: 14, marginBottom: 16 }}>
              <p style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--saffron-ink)' }}>{t('auth.demo_hint')}</p>
              <button type="button" className="btn btn-primary" style={{ width: '100%' }} disabled={busy} onClick={() => signIn(null, demo)}>{t('auth.demo_enter')}</button>
            </div>
          )}

          <div className="form-group">
            <label className="form-label" htmlFor="login-email">{t('auth.email')}</label>
            <input id="login-email" className="form-input" type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} required />
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="login-password">{t('auth.password')}</label>
            <input id="login-password" className="form-input" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required />
          </div>
          {error && <p role="alert" style={{ color: 'var(--danger)', fontSize: 13, margin: '0 0 12px' }}>{error}</p>}
          <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={busy}>
            {busy ? t('auth.signing_in') : t('auth.sign_in')}
          </button>
        </form>
      </section>
    </div>
  );
}
