import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api } from '../api/client';
import { I18nProvider } from '../i18n';
import AgentPage from './AgentPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function showPage(runs = []) {
  vi.spyOn(api, 'getAgentOverview').mockResolvedValue({
    settings: {
      market: 'PK', markets: { PK: { fixed: ['core'], agent: [] } },
      max_new: 5, daily_quota_cap: 8000, run_quota_budget: 1000, keyword_agent_enabled: true,
    },
    ready: { youtube: true, llm: true }, quota: { remaining: 8000, dailyLimit: 8000 }, runs,
  });
  vi.spyOn(api, 'getOutreachOverview').mockResolvedValue({ items: [] });
  render(<I18nProvider><AgentPage /></I18nProvider>);
}

test('a manual trial is sent once and cleared after a successful start', async () => {
  const start = vi.spyOn(api, 'startAgentRun').mockResolvedValue({ id: 'new' });
  showPage();
  const box = await screen.findByRole('checkbox', { name: /Try an adjacent audience/ });
  fireEvent.click(box);
  fireEvent.click(screen.getByRole('button', { name: 'Start run' }));
  await waitFor(() => expect(box).not.toBeChecked());
  expect(start).toHaveBeenCalledWith({ try_adjacent: true });
});

test('trial timeline separates attributed leads from pending and qualified leads', async () => {
  const adjacent = {
    trigger: 'low_yield', evidence: [{ new: 1, units: 100 }, { new: 0, units: 100 }],
    status: 'searched', keyword: 'Android tips Urdu', topic: 'android', reason: 'Test a related audience.',
    outcome: { new: 4, pending: 2, scored: 2, qualified: [{ name: 'Demo Hub', tier: 'P2', youtube_id: 'UCexample' }] },
  };
  showPage([{ id: 'latest', status: 'done', market: 'PK', steps: [{
    key: 'plan', status: 'done', detail: { adjacent, stop_reason: 'finished' },
  }] }]);
  expect(await screen.findByText(/Android tips Urdu/)).toBeInTheDocument();
  expect(screen.getByText(/1.0 \/ 0.0/)).toBeInTheDocument();
  expect(screen.getByText(/4 new after attribution · 2 queued · 2 scored · 1 P1/)).toBeInTheDocument();
  expect(screen.getByText('Demo Hub')).toHaveAttribute('href', 'https://www.youtube.com/channel/UCexample');
});
