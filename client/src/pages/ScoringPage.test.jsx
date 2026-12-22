import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '../i18n';
import { api } from '../api/client';
import ScoringPage from './ScoringPage';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const tier = { funnel: { sent: 50, reply: {}, cooperated: {} }, deals: { deals: 3, cost_per_user: 12.5 } };
function show(calibration) {
  vi.spyOn(api, 'getScoring').mockResolvedValue({
    state: {}, proposals: [], calibration: { created_at: '2026-12-01', ...calibration },
  });
  render(<I18nProvider><ScoringPage /></I18nProvider>);
}

test('switching markets selects a frozen cohort and warns about losing all activations', async () => {
  show({ tiers: { P1: { ...tier, creator_sensitivity: { creators: 3, range: [10, 15] } } },
    markets: { PK: { P1: { ...tier, creator_sensitivity: { creators: 2, zero_users: true } } } } });
  expect(await screen.findByText('¥10.00 – ¥15.00')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Calibration market'), { target: { value: 'PK' } });
  expect(screen.queryByText('¥10.00 – ¥15.00')).toBeNull();
  expect(screen.getByText(/No users left/)).toBeVisible();
  expect(api.getScoring).toHaveBeenCalledTimes(1);
});

test('existing snapshots retain historical costs without fabricated ranges', async () => {
  show({ tiers: { P1: tier } });
  expect(await screen.findByText(/predates the creator check/)).toBeVisible();
  expect(screen.getByText('¥12.50')).toBeVisible();
  expect(screen.queryByText('CPA excluding one creator')).toBeNull();
});
