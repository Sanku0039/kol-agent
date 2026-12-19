import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '../i18n';
import { api } from '../api/client';
import DecisionsPage from './DecisionsPage';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const base = {
  market: 'PK', goal: 'growth', placements: [], weights: [], creators: [], pool: 1, incomplete: 2, weeks: 4,
};
const creator = { id: 'c', name: 'Game Creator', fingerprint: 'abc', titles: ['Review'], tier: 'P3', version: 0 };
function show(response) {
  vi.spyOn(api, 'decisions').mockResolvedValue(response);
  const write = vi.spyOn(api, 'decide').mockResolvedValue({ ok: true });
  render(<I18nProvider><DecisionsPage /></I18nProvider>);
  return write;
}

test('campaign goal changes by market without changing the outreach settings', async () => {
  const write = show(base);
  fireEvent.click(await screen.findByRole('button', { name: 'Reach' }));
  await waitFor(() => expect(write).toHaveBeenCalledWith('PK', { goal: 'growth', action: 'goal', next: 'reach' }));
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
