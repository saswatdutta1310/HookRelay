import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mockReceiverApi,
  resetMockStore,
  setMockAllowPrivateTargets,
} from '../api/mock';
import { signStandardWebhook } from '../utils/standardWebhooks';
import { LabPanel } from './LabPanel';

describe('LabPanel (Task F6)', () => {
  beforeEach(() => {
    resetMockStore();
    setMockAllowPrivateTargets(true);
  });

  afterEach(() => {
    setMockAllowPrivateTargets(false);
    resetMockStore();
  });

  it('creates an endpoint, uses its secret via helper, toggles reject_invalid, and renders signature_valid column', async () => {
    const onEndpointCreated = vi.fn();
    const onNotify = vi.fn();

    render(
      <LabPanel
        endpoints={[]}
        onEndpointCreated={onEndpointCreated}
        onOpenSendEvent={vi.fn()}
        onNotify={onNotify}
      />,
    );

    // 1. Register endpoint for /r/demo
    const createBtn = screen.getByRole('button', {
      name: 'Create endpoint for this receiver',
    });
    fireEvent.click(createBtn);

    await waitFor(() => {
      expect(onEndpointCreated).toHaveBeenCalledTimes(1);
    });
    const createdSecret = onEndpointCreated.mock.calls[0][0].secret as string;
    expect(createdSecret.startsWith('whsec_')).toBe(true);

    // 2. Click "Use this endpoint's secret" helper
    const useSecretBtn = await screen.findByRole('button', {
      name: "Use this endpoint's secret",
    });
    fireEvent.click(useSecretBtn);

    const secretInput = screen.getByLabelText(/signing_secret/) as HTMLInputElement;
    await waitFor(() => {
      expect(secretInput.value).toBe(createdSecret);
    });

    // 3. Toggle reject_invalid
    const rejectToggle = screen.getByLabelText(
      /Reject invalid signatures with HTTP 401/,
    ) as HTMLInputElement;
    expect(rejectToggle.checked).toBe(false);
    fireEvent.click(rejectToggle);
    await waitFor(() => {
      expect(rejectToggle.checked).toBe(true);
    });

    // 4. Simulate valid signed + invalid signed requests arriving at /r/demo
    const nowTs = Math.floor(Date.now() / 1000).toString();
    const body = '{"hello":"lab"}';
    const validSig = await signStandardWebhook(createdSecret, 'evt_1', nowTs, body);

    await mockReceiverApi.receiveSimulated(
      'demo',
      {
        'webhook-id': 'evt_1',
        'webhook-timestamp': nowTs,
        'webhook-signature': validSig,
        'hookrelay-attempt': '1',
      },
      body,
    );
    await mockReceiverApi.receiveSimulated(
      'demo',
      {
        'webhook-id': 'evt_2',
        'webhook-timestamp': nowTs,
        'webhook-signature': 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        'hookrelay-attempt': '1',
      },
      body,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    const table = await screen.findByRole('table', { name: 'Received requests log' });
    expect(
      within(table).getByRole('columnheader', { name: 'signature_valid' }),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(within(table).getByText('true (valid)')).toBeInTheDocument();
      expect(within(table).getByText('false (invalid)')).toBeInTheDocument();
    });
    expect(within(table).getByText('HTTP 200')).toBeInTheDocument();
    expect(within(table).getByText('HTTP 401')).toBeInTheDocument();
  });
});
