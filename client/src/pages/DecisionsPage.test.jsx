import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '../i18n';
import { api } from '../api/client';
import NegotiationDesk from './Negotiations';
import DecisionsPage from './DecisionsPage';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const base = {
  market: 'PK', goal: 'growth', placements: [], weights: [], creators: [], pool: 1, incomplete: 2, weeks: 4,
};
const trackFixtures = [{id:'core',terms:['alpha','beta'],manual:false},{id:'games',terms:['games'],manual:true}];

test('track setup sends local evidence, terms and thresholds only on save', async () => {
  const write=show({...base,policy:{rule:{remaining:50000}},strategy:{plan:null,tracks:trackFixtures,
    defaults:{runs:3,terms:2},foreign:[]}});
  fireEvent.click(await screen.findByText('Tracks'));
  fireEvent.change(screen.getByLabelText('Local evidence'),{target:{value:'interviews 2026'}});
  fireEvent.change(screen.getByLabelText('Consecutive runs'),{target:{value:'4'}});
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Enable track strategy'));
  await waitFor(()=>expect(write).toHaveBeenCalledWith('PK',expect.objectContaining({
    action:'tracks',main:'core',profile:'interviews 2026',options:{runs:4,terms:2},tracks:trackFixtures,
  })));
});

test('Indonesia profile preview cannot save research into the active market', async () => {
  const write=show({...base,policy:{rule:{remaining:1000}},strategy:{plan:null,tracks:trackFixtures,foreign:[],defaults:{terms:2}}});
  const preview=vi.spyOn(api,'trackProfile').mockResolvedValue({target:'ID',terms:['local'],hypothesis:'Test only',counterexample:'Missing'});
  fireEvent.click(await screen.findByText('Tracks'));
  fireEvent.change(screen.getByLabelText('Preview market'),{target:{value:'ID'}});
  fireEvent.change(screen.getByLabelText('Local evidence'),{target:{value:'Survey in Jakarta'}});
  fireEvent.click(screen.getByText('Preview hypothesis'));
  expect(await screen.findByText('Test only')).toBeVisible();
  expect(preview).toHaveBeenCalledWith('PK',{goal:'growth',target:'ID',evidence:'Survey in Jakarta'});
  expect(screen.getByText('Enable track strategy')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Preview market'),{target:{value:'PK'}});
  expect(screen.getByLabelText('Local evidence')).toHaveValue('');
  expect(write).not.toHaveBeenCalled();
});

test('a track comparison is distinct from random sampling', async () => {
  const plan={tracks:trackFixtures,main:'core',options:{perBand:2},streak:[],models:{},revision:'r'};
  const write=show({...base,policy:{rule:{remaining:100000}},strategy:{plan,foreign:[],totals:{},perTrack:[],trials:[],events:[]}});
  fireEvent.click(await screen.findByText('Tracks'));
  fireEvent.change(screen.getByLabelText('Sampling method'),{target:{value:'compare'}});
  fireEvent.click(screen.getByText('Draw pilot sample'));
  await waitFor(()=>expect(write).toHaveBeenCalledWith('PK',{action:'track_sample',goal:'growth',size:2,design:'compare',track:'core'}));
});

const creator = { id: 'c', name: 'Game Creator', fingerprint: 'abc', titles: ['Review'], tier: 'P3', version: 0 };
function show(response) {
  vi.spyOn(api, 'decisions').mockResolvedValue(response);
  const write = vi.spyOn(api, 'decide').mockResolvedValue({ ok: true });
  render(<I18nProvider><DecisionsPage /></I18nProvider>);
  return write;
}

test('negotiator logs a manual price without loading admin scores', async ()=>{
  const read=vi.spyOn(api,'decisions');
  const c={id:'case',name:'Test name',terms:'trial',email:'test@example.test',weeks:4,round:1,state:'ready',done:0,limit:2};
  vi.spyOn(api,'blind').mockResolvedValue({items:[c]});
  const log=vi.spyOn(api,'recordBlind').mockResolvedValue({ok:true});
  render(<I18nProvider><NegotiationDesk /></I18nProvider>);
  fireEvent.change(await screen.findByLabelText(/First offer/),{target:{value:'321.23'}});
  fireEvent.click(screen.getByText('Log manual contact'));
  await waitFor(()=>expect(log).toHaveBeenCalledWith('PK',{action:'contact',id:c.id,round:1,state:'ready',done:0,offer:32123}));
  expect(read).not.toHaveBeenCalled();
});

test('loss budget form converts the included contingency separately',async ()=>{
  const write=show({...base,policy:{notices:[],holds:[],results:[]}});
  fireEvent.click(await screen.findByText('Cost controls'));
  fireEvent.change(screen.getByLabelText(/Loss ceiling/),{target:{value:'100.89'}});
  fireEvent.change(screen.getByLabelText(/Included contingency/),{target:{value:'20'}});
  fireEvent.click(screen.getByText('Save loss budget'));
  await waitFor(()=>expect(write).toHaveBeenCalledWith('PK',{goal:'growth',action:'loss_limits',cap:10089,buffer:2000,minimum:20,stage:'growth',competition:'normal'}));
});

test('batch registration only sends agreed prices and independent forecasts',async ()=>{
  const c={...creator,strategy:{pilot:'set',arm:'blind'}};
  const write=show({...base,creators:[c],policy:{loss:{}},batch:{id:'pilot',status:'open'},blind:{enabled:true,groups:[],
    cases:[{id:'case',cohort:'set',channel_id:c.id,round:1,created_at:'2026-01-01',name:c.name,terms:'R1',state:'agreed',agreed:1200}]}});
  fireEvent.click(await screen.findByText('Blind study'));
  fireEvent.click(screen.getByText(/Allocate by projected/));
  fireEvent.change(screen.getByLabelText(/Rewards/),{target:{value:'6'}});
  fireEvent.change(screen.getByLabelText(/Activations/),{target:{value:'200'}});
  fireEvent.change(screen.getByLabelText(/Contribution per user/),{target:{value:'0.08'}});
  fireEvent.click(screen.getByText('Allocate and record within budget'));
  await waitFor(()=>expect(write).toHaveBeenCalledWith('PK',expect.objectContaining({action:'allocate_blind',cohort:'set',
    offers:[{id:'c',fingerprint:'abc',version:0,quote:1200,reward:600,expected_users:200,unit_value:8}]})));
});

test('campaign goal changes by market without changing the outreach settings', async () => {
  const write = show(base);
  fireEvent.click(await screen.findByRole('button', { name: 'Reach' }));
  await waitFor(() => expect(write).toHaveBeenCalledWith('PK', { goal: 'growth', action: 'goal', next: 'reach' }));
});

test('anomaly review explains the spike directly without starting a new lookup or deciding for the operator', async () => {
  const checks = [{ number: 4, id: 'fourth', peers: 4, high: true,
    views: 500000, likes: .0024, comments: .000204, baseline: { views: 13000, likes: .051, comments: .00662 } }];
  const write = show({ ...base, creators: [{ ...creator, block: 'anomaly', videos: { alerts: ['spike'], checks } }] });
  fireEvent.click(await screen.findByRole('button', { name: /Review · 1/ }));
  expect(screen.getByText('Highly unusual')).toBeVisible();
  expect(screen.getByText(/38.5×/)).toBeVisible();
  expect(screen.getByText('Like rate 0.24% / 5.10%')).toBeVisible();
  expect(screen.getByText('Comment rate 0.02% / 0.66%')).toBeVisible();
  expect(screen.getByRole('link', { name: /Video 4/ })).toHaveAttribute('href', 'https://www.youtube.com/watch?v=fourth');
  expect(screen.getByRole('button', { name: 'Allow outreach' })).toBeDisabled();
  expect(write).not.toHaveBeenCalled();
});

test('the reviewer can accept a gambling signal without declaring it a false positive', async () => {
  const write=show({...base,creators:[{...creator,tier:'P1',gambling:true,risk:true,block:'brand_safety'}]});
  fireEvent.click(await screen.findByRole('button',{name:/Review · 1/}));
  fireEvent.change(screen.getByPlaceholderText('Review rationale'),{target:{value:'Reviewed promotion context'}});
  const allow=screen.getByRole('button',{name:'Allow outreach'});
  expect(allow).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/Reviewed gambling content/));
  fireEvent.click(allow);
  await waitFor(()=>expect(write).toHaveBeenCalledWith('PK',expect.objectContaining({
    action:'review',decision:'approve',gambling_reviewed:true,
  })));
  expect(write.mock.calls[0][1]).not.toHaveProperty('false_positive');
});

test('a safety hold needs explicit verification and a reason', async () => {
  const write = show({ ...base, creators: [{ ...creator, risk: true, block: 'brand_safety' }] });
  fireEvent.click(await screen.findByRole('button', { name: /Review · 1/ }));
  const allow = screen.getByRole('button', { name: 'Return to pool' });
  expect(allow).toBeDisabled();
  fireEvent.change(screen.getByPlaceholderText('Review rationale'), { target: { value: 'Critique of a scam' } });
  expect(allow).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(allow);
  await waitFor(() => expect(write).toHaveBeenCalledWith('PK', expect.objectContaining({
    action: 'review', fingerprint: 'abc', false_positive: true, decision: 'approve',
  })));
});

test('cost controls save integer cents and group size in the selected market', async () => {
  const write = show({ ...base, policy: { notices: [], holds: [], results: [] } });
  fireEvent.click(await screen.findByText('Cost controls'));
  fireEvent.change(screen.getByLabelText(/Monthly cap/), { target: { value: '110.21' } });
  fireEvent.change(screen.getByLabelText(/Cost limit/), { target: { value: '20' } });
  fireEvent.click(screen.getByText('Save controls'));
  await waitFor(() => expect(write).toHaveBeenCalledWith('PK', {
    goal: 'growth', action: 'limits', monthly_cap: 11021, unit_limit: 2000, min_creators: 5,
  }));
});

test.each(['growth', 'reach'])('learning explains the ROI policy for %s', async goal => {
  show({ ...base, goal, weights: [{ tier: 'P2', weights: [50, 30, 20], n: 25, version: 1,
    mix: { rule: 60 }, sources: { n: 20, weeks: 4, candidate: 20, roi_blocked: goal === 'reach',
      before: { per100: 5, roi: 1.8 }, after: { per100: 8, roi: 1.2 } } }] });
  fireEvent.click(await screen.findByText('Learning'));
  expect(screen.getByText(/Paired creators 20/)).toHaveTextContent('Rule 60% / Model 40%');
  expect(screen.getByText(/Candidate rule weight 20%/)).toHaveTextContent('ROI 180.00% → 120.00%');
  if (goal === 'growth') {
    expect(screen.getByText(/ROI is informational/)).toBeVisible();
    expect(screen.queryByText(/ROI check failed/)).toBeNull();
  } else {
    expect(screen.getByText(/ROI check failed/)).toBeVisible();
    expect(screen.queryByText(/ROI is informational/)).toBeNull();
  }
});

test.each([['', null], ['0', 0], ['128.99', 12899]])('settles attributed value "%s" in cents', async (input, saved) => {
  const write = show({ ...base, placements: [{ ...creator, quote: 10000, goal: 'growth',
    due_at: '2019-01-01', imports: [] }] });
  fireEvent.click(await screen.findByText('Budget & results'));
  fireEvent.change(screen.getByLabelText(/Total/), { target: { value: '100' } });
  fireEvent.change(screen.getByLabelText(/Activated users/), { target: { value: '8' } });
  fireEvent.change(screen.getByLabelText(/Attributed value/), { target: { value: input } });
  fireEvent.click(screen.getByLabelText('Final results confirmed'));
  fireEvent.click(screen.getByText('Settle'));
  await waitFor(() => expect(write).toHaveBeenCalledWith('PK', expect.objectContaining({
    action: 'settle', cost: 10000, contribution: saved, users: 8,
  })));
});

test('a personal cost hold has no approval shortcut', async () => {
  show({ ...base, creators: [{ ...creator, block: 'creator_cost' }] });
  fireEvent.click(await screen.findByText(/Held/));
  expect(screen.getByText('Activation cost above limit')).toBeVisible();
  expect(screen.queryByText('Return to pool')).toBeNull();
});

test('weekly recovery appears before a final settlement can be confirmed', async () => {
  show({ ...base, placements: [{ ...creator, goal: 'growth', due_at: '2099-05-01', feedback: {
    periods: [{ week: 2, date: '2025-02-16', cost: 50000, users: 20, cpa: 2500, recovered: true }],
  } }] });
  fireEvent.click(await screen.findByText('Budget & results'));
  expect(screen.getByText(/eligible again/)).toBeVisible();
  expect(screen.getByText(/CPA ¥25.00/)).toBeVisible();
  expect(screen.queryByText('Settle')).toBeNull();
});

test('weekly watch distinguishes rising channels and missing evidence from signed observations', async () => {
  const row = { ...creator, status: 'ok', at: '2026-01-15', potential: true, subscribers: 11000,
    median_views: 3500, subscriber_growth: 0.1, view_growth: 0.4, engagement: 0.06 };
  show({ ...base, growth: [row, { id: 'x', name: 'Pending' }],
    placements: [{ ...creator, goal: 'growth', settled_at: '2026-01-13', signed_growth: {
      at: '2026-01-08', status: 'ok', subscribers: 10000, median_views: 2500,
    } }] });
  fireEvent.click(await screen.findByText('Growth watch'));
  expect(screen.getByText('Views rising')).toBeVisible();
  expect(screen.getByText('Median engagement 6.00%')).toBeVisible();
  expect(screen.getByText(/Subscribers.*10.00%/)).toBeVisible();
  expect(screen.getByText('Awaiting first check')).toBeVisible();
  fireEvent.click(screen.getByText('Budget & results'));
  fireEvent.click(screen.getByText('Weekly data available at signing'));
  expect(screen.getByText('2026-01-08')).toBeVisible();
  expect(screen.queryByText('2026-01-15')).toBeNull();
});

test('earned P1 shows all three comparisons and aggregated learning, without another P3 trial', async () => {
  const advancement = { at: '2025-03-30', checks: [1, 2, 3].map(id => ({
    id, at: '2025-0' + id + '-28', per100: 12, median: 8, peers: 5, limit: 2000,
  })) };
  show({ ...base, creators: [{ ...creator, tier: 'P1', advancement, guidance: { n: 0 } }],
    p3_learning: { weeks: 4, minimum: 5, promoted: 5, traits: [
      { metric: 'keyword', keyword: 'phone reviews', matches: 5, n: 5, peer_matches: 1, peer_n: 7 },
    ] } });
  fireEvent.click(await screen.findByText(/Three qualifying settlements/));
  expect(screen.getAllByText(/Median 8.00/)).toHaveLength(3);
  fireEvent.click(screen.getByText('Negotiation and commitment'));
  fireEvent.change(screen.getByLabelText(/Agreed cost/), { target: { value: '50' } });
  expect(screen.getByText('Record commitment')).toBeEnabled();
  fireEvent.click(screen.getByText('Learning'));
  expect(screen.getByText(/phone reviews/)).toHaveTextContent('Promoted 5/5 · Peers 1/7');
});

test('the reserve tab enforces the individual P3 spending limit', async () => {
  show({ ...base, batch: { goal: 'growth', status: 'open', remaining: 10000 },
    creators: [{ ...creator, reserve: { held_at: '2025-02-02', phase: 'trial', checked_at: '2025-04-12', remaining: 1000 },
      guidance: { n: 3 } }] });
  fireEvent.click(await screen.findByRole('button', { name: /Reserve & pilots/ }));
  expect(screen.getByText('P3 pilot only')).toBeVisible();
  fireEvent.click(screen.getByText('Negotiation and commitment'));
  const input = screen.getByLabelText(/Agreed cost/);
  fireEvent.change(input, { target: { value: '10.01' } });
  expect(screen.getByText('Record commitment')).toBeDisabled();
  expect(screen.getByText(/Over this creator/)).toBeVisible();
  fireEvent.change(input, { target: { value: '10' } });
  expect(screen.getByText('Record commitment')).toBeEnabled();
});

test('P3 cost above the available batch balance cannot be committed', async () => {
  show({ ...base, batch: { goal: 'growth', status: 'open', remaining: 3000 },
    creators: [{ ...creator, guidance: { n: 1, prior: 1, usual_users: 5 } }] });
  fireEvent.click(await screen.findByText('Negotiation and commitment'));
  const quote = screen.getByLabelText(/Agreed cost/);
  fireEvent.change(quote, { target: { value: '31' } });
  expect(screen.getByText('Record commitment')).toBeDisabled();
  fireEvent.change(quote, { target: { value: '30' } });
  expect(screen.getByText('Record commitment')).toBeEnabled();
  expect(screen.getByText(/CPA at past volume/)).toHaveTextContent('¥6.00');
});
