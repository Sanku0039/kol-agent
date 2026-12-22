// The shell: login gate, sidebar with the seven pages, header strip with
// the agent's status, and the routes.
import React, { Component, Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { api, getToken, setToken } from './api/client';
import { useI18n } from './i18n';
import BrandIcon from './components/BrandIcon';
import AgentStatusBar from './components/AgentStatusBar';
import ErrorCard from './components/ErrorCard';
import NegotiationDesk from './pages/Negotiations';
import LoginPage from './pages/LoginPage';

const AgentPage = lazy(() => import('./pages/AgentPage'));
const DiscoveryPage = lazy(() => import('./pages/DiscoveryPage'));
const OutreachPage = lazy(() => import('./pages/OutreachPage'));
const CreatorsPage = lazy(() => import('./pages/CreatorsPage'));
const RoiPage = lazy(() => import('./pages/RoiPage'));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage'));
const ScoringPage = lazy(() => import('./pages/ScoringPage'));
const DecisionsPage = lazy(() => import('./pages/DecisionsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));

// 24px stroke icons, one per page.
const ICONS = {
  decisions: 'M3 4h18M4 4l4 9H1l3-9m16 0 3 9h-7l4-9m-8 0v16m-5 0h10',
  agent: 'M12 3v3m0 12v3M3 12h3m12 0h3M7 7l2 2m6 6 2 2m0-10-2 2m-6 6-2 2M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
  discovery: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm9 16-4-4',
  outreach: 'M4 6h16v12H4zM4 7l8 6 8-6',
  creators: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-6 9a6 6 0 0 1 12 0M17 11a3 3 0 1 0 0-6m2 15a5 5 0 0 0-3-4.6',
  roi: 'M4 19h16M7 16V9m5 7V5m5 11v-4',
  analytics: 'M4 18l5-6 4 3 7-9M4 4v16h16',
  scoring: 'M9 11l3 3 8-8M20 12v7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h11',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-2-1.2L14.5 3h-5l-.4 2.6a7.5 7.5 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 2 1.2l.4 2.6h5l.4-2.6a7.5 7.5 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2Z',
};

function Icon({ name }) {
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

const NAV = [
  { group: 'nav.group_work', items: [{ to: '/agent', icon: 'agent', label: 'nav.agent_home' }] },
  {
    group: 'nav.group_flow',
    items: [
      { to: '/discovery', icon: 'discovery', label: 'nav.discovery', step: 1 },
      { to: '/decisions', icon: 'decisions', label: 'nav.decisions' },
      { to: '/outreach', icon: 'outreach', label: 'nav.outreach', step: 2 },
      { to: '/creators', icon: 'creators', label: 'nav.kol_database', step: 3 },
    ],
  },
  {
    group: 'nav.group_results',
    items: [
      { to: '/roi', icon: 'roi', label: 'nav.roi' },
      { to: '/analytics', icon: 'analytics', label: 'nav.analytics' },
      { to: '/scoring', icon: 'scoring', label: 'nav.scoring' },
    ],
  },
];

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidUpdate(prev) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  render() {
    if (this.state.error) {
      return <div className="page-container"><ErrorCard error={this.state.error} onRetry={() => this.setState({ error: null })} /></div>;
    }
    return this.props.children;
  }
}

function Layout({ user, demo, onLogout }) {
  const { t, lang, setLang } = useI18n();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { setMenuOpen(false); }, [location.pathname]);

  const link = (it) => (
    <NavLink key={it.to} to={it.to} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`} title={t(it.label)}>
      <Icon name={it.icon} />
      <span className="nav-label">{t(it.label)}</span>
      {it.step && <span className="nav-step">{it.step}</span>}
    </NavLink>
  );

  return (
    <div className="app">
      <aside className={`sidebar${menuOpen ? ' open' : ''}`} aria-label={t('common.menu')}>
        <div className="sidebar-brand">
          <span style={{ fontSize: 32 }}><BrandIcon /></span>
          <span className="wordmark">KOL Agent</span>
        </div>
        <div className="sidebar-scope">{t('nav.scope')}</div>
        <nav>
          {NAV.map(g => (
            <div key={g.group} className="nav-group">
              <div className="nav-group-title">{t(g.group)}</div>
              {g.items.map(link)}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          {link({ to: '/settings', icon: 'settings', label: 'nav.settings' })}
          <div className="sidebar-user">{user?.email}</div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <button type="button" className="btn-icon menu-btn" aria-label={t('common.menu')} title={t('common.menu')} onClick={() => setMenuOpen(o => !o)}>☰</button>
          <AgentStatusBar />
          <div className="lang-switch" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <label className="sr-only" htmlFor="lang">{t('common.language')}</label>
            <select id="lang" className="form-input" style={{ width: 'auto', padding: '5px 8px', fontSize: 13 }} value={lang} onChange={e => setLang(e.target.value)}>
              <option value="zh">中文</option>
              <option value="en">English</option>
            </select>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onLogout}>{t('common.logout')}</button>
          </div>
        </header>
        {demo && <div className="demo-banner">{t('demo.banner')}</div>}
        <main>
          <ErrorBoundary resetKey={location.pathname}>
            <Suspense fallback={<div className="page-container"><p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p></div>}>
              <Routes>
                <Route path="/" element={<Navigate to="/agent" replace />} />
                <Route path="/agent" element={<AgentPage />} />
                <Route path="/discovery" element={<DiscoveryPage />} />
                <Route path="/decisions" element={<DecisionsPage />} />
                <Route path="/outreach" element={<OutreachPage />} />
                <Route path="/creators" element={<CreatorsPage />} />
                <Route path="/roi" element={<RoiPage />} />
                <Route path="/analytics" element={<AnalyticsPage />} />
                <Route path="/scoring" element={<ScoringPage />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="*" element={<Navigate to="/agent" replace />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState({ checking: true, user: null, demo: false });

  const check = useCallback(async () => {
    if (!getToken()) return setSession({ checking: false, user: null, demo: false });
    try {
      const me = await api.me();
      setSession({ checking: false, user: me.user, demo: !!me.demo });
    } catch {
      setSession({ checking: false, user: null, demo: false });
    }
  }, []);

  useEffect(() => {
    check();
    const onLogout = () => setSession({ checking: false, user: null, demo: false });
    window.addEventListener('kol-agent:logout', onLogout);
    return () => window.removeEventListener('kol-agent:logout', onLogout);
  }, [check]);

  if (session.checking) return null;
  if (session.user?.role === 'negotiator') return <NegotiationDesk onLogout={() => {
    setToken(null);
    setSession({ checking: false, user: null, demo: false });
  }} />;
  return (
    <BrowserRouter>
      {session.user
        ? <Layout user={session.user} demo={session.demo} onLogout={() => { setToken(null); setSession({ checking: false, user: null, demo: false }); }} />
        : <LoginPage onLoggedIn={check} />}
    </BrowserRouter>
  );
}
