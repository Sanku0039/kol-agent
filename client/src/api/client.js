// The one place the browser talks to the server. Every call goes to /api
// with the login token; errors come back as Error objects carrying the
// server's `code` so pages can show a specific message.

const TOKEN_KEY = 'kol_agent_token';

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}

export function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* private mode: the session just won't survive a reload */ }
}

async function request(path, { method = 'GET', body } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    const err = new Error('Network error: is the server running?');
    err.code = 'NETWORK';
    throw err;
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login') {
      setToken(null);
      window.dispatchEvent(new Event('kol-agent:logout'));
    }
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.code = data?.code || null;
    err.status = res.status;
    throw err;
  }
  return data;
}

const qs = (o) => {
  const s = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
  return s ? `?${s}` : '';
};

export const api = {
  trackProfile: (market, body) => request('/decisions/' + market + '/profile', { method: 'POST', body }),
  blind: market => request('/blind/' + market),
  recordBlind: (market, body) => request('/blind/' + market, { method: 'POST', body }),
  lossEstimate: (market, body) => request('/decisions/' + market + '/estimate', { method: 'POST', body }),
  decisions: market => request('/decisions/' + market),
  weeklyHistory: (market,id) => request('/decisions/'+market+'/placements/'+encodeURIComponent(id)+'/weekly-history'),
  saveUserQuality: (market,items) => request('/decisions/'+market+'/quality',{method:'POST',body:{items}}),
  trackVideo: (market, body) => request('/decisions/' + market + '/video', { method: 'POST', body }),
  refreshCreator: (market, body) => request('/decisions/' + market + '/refresh', { method: 'POST', body }),
  decide: (market, body) => request('/decisions/' + market, { method: 'POST', body }),
  // Session
  health: () => request('/health'),
  login: (email, password) => request('/auth/login', { method: 'POST', body: { email, password } }),
  me: () => request('/auth/me'),
  getSettingsStatus: () => request('/settings/status'),

  // KOL Agent
  getAgentOverview: () => request('/agent/overview'),
  saveAgentSettings: (data) => request('/agent/settings', { method: 'PUT', body: data }),
  startAgentRun: (body = {}) => request('/agent/runs', { method: 'POST', body }),
  getAgentRun: (id) => request(`/agent/runs/${encodeURIComponent(id)}`),
  stopAgentRun: (id) => request(`/agent/runs/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {} }),
  resumeAgentRun: id => request('/agent/runs/'+encodeURIComponent(id)+'/resume',{method:'POST',body:{}}),
  saveDispatch: body => request('/agent/dispatch',{method:'PUT',body}),

  // Discovery
  getDiscoveryPresets: () => request('/discovery/presets'),
  getSearches: () => request('/discovery/searches'),
  startSearch: (data) => request('/discovery/searches', { method: 'POST', body: data }),
  getSearch: (id) => request(`/discovery/searches/${encodeURIComponent(id)}`),
  reviewSearch: (id, data = {}) => request(`/discovery/searches/${encodeURIComponent(id)}/review`, { method: 'POST', body: data }),
  translateSearch: (id) => request(`/discovery/searches/${encodeURIComponent(id)}/translate`, { method: 'POST', body: {} }),

  // Outreach
  getOutreachOverview: () => request('/outreach/overview'),
  saveOutreachSettings: (data) => request('/outreach/settings', { method: 'PUT', body: data }),
  generateOutreachDrafts: (data = {}) => request('/outreach/drafts', { method: 'POST', body: data }),
  findContacts: (channelIds) => request('/outreach/contacts', { method: 'POST', body: channelIds ? { channel_ids: channelIds } : {} }),
  getOutreachEmail: (emailId) => request(`/outreach/emails/${encodeURIComponent(emailId)}`),
  updateOutreachDraft: (emailId, data) => request(`/outreach/emails/${encodeURIComponent(emailId)}`, { method: 'PATCH', body: data }),
  reviewOutreachDraft: (emailId, approved) => request(`/outreach/emails/${encodeURIComponent(emailId)}/review`, { method: 'PUT', body: { approved } }),
  getDailySummary: () => request('/outreach/daily-summary'),
  resolveOutreachCheck: (emailId, sent) => request(`/outreach/emails/${encodeURIComponent(emailId)}/checked`, { method: 'PUT', body: { sent } }),
  setOutreachStage: (emailId, data) => request(`/outreach/emails/${encodeURIComponent(emailId)}/stage`, { method: 'PUT', body: data }),
  sendOutreach: (emailIds, enableAuto) => request('/outreach/send', { method: 'POST', body: { email_ids: emailIds, enable_auto: !!enableAuto } }),
  setOutreachManualEmail: (channelId, email) => request(`/outreach/channels/${encodeURIComponent(channelId)}/manual-email`, { method: 'POST', body: { email } }),
  retryFailedOutreach: () => request('/outreach/retry-failed', { method: 'POST', body: {} }),
  syncOutreachReplies: () => request('/outreach/replies/sync', { method: 'POST', body: {} }),
  confirmContactIdentity: body => request('/outreach/contact-identities',{method:'POST',body}),
  reviewDecline: (id,body) => request('/outreach/replies/'+encodeURIComponent(id)+'/review',{method:'POST',body}),
  confirmBusinessContact: body => request('/outreach/contacts/confirm',{method:'POST',body}),
  selectBackupEmail: id => request('/outreach/channels/'+encodeURIComponent(id)+'/backup',{method:'POST',body:{}}),
  addOutreachGmail: (data) => request('/outreach/mailboxes', { method: 'POST', body: data }),
  deleteMailbox: (id) => request(`/outreach/mailboxes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testOutreachSender: (key) => request('/outreach/mailboxes/test', { method: 'POST', body: { key } }),

  // Creators
  previewKolImport: (data) => request('/creators/import/preview', { method: 'POST', body: data }),
  commitKolImport: (data) => request('/creators/import/commit', { method: 'POST', body: data }),

  // ROI
  getDeals: () => request('/deals'),
  saveDealSettings: (data) => request('/deals/settings', { method: 'PUT', body: data }),
  createDeal: (data) => request('/deals', { method: 'POST', body: data }),
  updateDeal: (id, data) => request(`/deals/${encodeURIComponent(id)}`, { method: 'PUT', body: data }),
  deleteDeal: (id) => request(`/deals/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  importWeekly: (data) => request('/deals/weekly', { method: 'POST', body: data }),
  undoDealImport: (id) => request(`/deals/imports/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  linkDeals: () => request('/deals/link', { method: 'POST', body: {} }),

  // Analytics
  getAnalytics: (days) => request(`/analytics${qs({ days })}`),

  // Scoring proposals
  getScoring: () => request('/scoring'),
  getScoringProposal: (id) => request(`/scoring/proposals/${encodeURIComponent(id)}`),
  createScoringProposal: (body) => request('/scoring/proposals', { method: 'POST', body }),
  scoringAction: (id, action, body) => request(`/scoring/proposals/${encodeURIComponent(id)}/${action}`, { method: 'POST', body }),
};
