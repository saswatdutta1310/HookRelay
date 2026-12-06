import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { getMockEndpointSecretsMeta, resetMockStore } from '../api/mock';
import type { Endpoint } from '../api/types';
import { CircuitStateBadge, EndpointDetailSection } from './EndpointDetailSection';
import { RightInspectorPanel } from './RightInspectorPanel';

function makeEndpoint(overrides: Partial<Endpoint> = {}): Endpoint {
  return {
    id: '55555555-5555-4555-8555-555555555555',
    url: 'https://analytics-paused.example/v1/hook',
    description: 'Analytics stream',
    event_types: ['order.created'],
    status: 'paused',
    timeout_ms: 10000,
    created_at: '2026-12-02T11:50:00Z',
    circuit: {
      state: 'open',
      consecutive_failures: 5,
      open_until: '2026-12-06T12:00:05.000Z',
    },
    ...overrides,
  };
}

describe('EndpointDetailSection (Task F2)', () => {
  beforeEach(() => {
    resetMockStore();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMockStore();
  });

  it('renders circuit badge with a live 1s countdown until due now', () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-06T12:00:00.000Z');
    vi.setSystemTime(baseMs);

    render(
      <CircuitStateBadge
        state="open"
        openUntil={new Date(baseMs + 5000).toISOString()}
      />,
    );

    expect(screen.getByText('open')).toBeInTheDocument();
    expect(screen.getByText('· in 5s')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText('· in 3s')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText('· due now')).toBeInTheDocument();
  });

  it('shows active, degraded, and paused endpoint statuses clearly in detail view', () => {
    const baseProps = {
      events: [],
      endpoints: [],
      oneTimeSecret: null,
      replayingId: null,
      onCloseDrawer: vi.fn(),
      onInspectDelivery: vi.fn(),
      onReplayDelivery: vi.fn(),
      onFilterDeliveriesByEvent: vi.fn(),
      onEndpointCreated: vi.fn(),
      onEventSent: vi.fn(),
      onCancelComposer: vi.fn(),
      onDismissSecret: vi.fn(),
    };

    const { rerender } = render(
      <RightInspectorPanel
        {...baseProps}
        target={{
          kind: 'endpoint',
          item: makeEndpoint({
            status: 'active',
            circuit: { state: 'closed', consecutive_failures: 0, open_until: null },
          }),
        }}
      />,
    );
    expect(screen.getByText('active')).toBeInTheDocument();
    expect(screen.getByText(/Active — circuit closed/)).toBeInTheDocument();

    rerender(
      <RightInspectorPanel
        {...baseProps}
        target={{
          kind: 'endpoint',
          item: makeEndpoint({
            status: 'degraded',
            circuit: { state: 'half_open', consecutive_failures: 5, open_until: null },
          }),
        }}
      />,
    );
    expect(screen.getByText('degraded')).toBeInTheDocument();
    expect(screen.getAllByText('half_open').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Degraded — circuit half-open/)).toBeInTheDocument();

    rerender(
      <RightInspectorPanel
        {...baseProps}
        target={{
          kind: 'endpoint',
          item: makeEndpoint({
            status: 'paused',
            circuit: {
              state: 'open',
              consecutive_failures: 5,
              open_until: new Date(Date.now() + 30_000).toISOString(),
            },
          }),
        }}
      />,
    );
    expect(screen.getByText('paused')).toBeInTheDocument();
    expect(screen.getAllByText('open').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/in \d+s/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Paused — circuit open/)).toBeInTheDocument();
  });

  it('resets an open circuit on the mock via Reset Circuit button', async () => {
    const endpointsRes = await apiClient.listEndpoints();
    const pausedEp = endpointsRes.data.find((ep) => ep.status === 'paused')!;
    expect(pausedEp.circuit.state).toBe('open');

    const onEndpointUpdated = vi.fn();
    const onNotify = vi.fn();

    render(
      <EndpointDetailSection
        endpoint={pausedEp}
        onEndpointUpdated={onEndpointUpdated}
        onNotify={onNotify}
      />,
    );

    const resetBtn = screen.getByRole('button', { name: 'Reset Circuit' });
    expect(resetBtn).toBeEnabled();
    fireEvent.click(resetBtn);

    await waitFor(() => {
      expect(onEndpointUpdated).toHaveBeenCalledTimes(1);
    });

    const updated = onEndpointUpdated.mock.calls[0][0] as Endpoint;
    expect(updated.status).toBe('active');
    expect(updated.circuit.state).toBe('closed');
    expect(updated.circuit.consecutive_failures).toBe(0);
    expect(updated.circuit.open_until).toBeNull();
    expect(onNotify).toHaveBeenCalledWith(
      'success',
      'Circuit breaker reset',
      expect.stringContaining('closed/active'),
    );
  });

  it('opens keyboard-accessible Rotate Secret dialog, validates overlap, shows secret once with copy, and keeps drawer open on Escape', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const endpointsRes = await apiClient.listEndpoints();
    const ep = endpointsRes.data[0];
    const onCloseDrawer = vi.fn();
    const onNotify = vi.fn();

    render(
      <RightInspectorPanel
        target={{ kind: 'endpoint', item: ep }}
        events={[]}
        endpoints={endpointsRes.data}
        oneTimeSecret={null}
        replayingId={null}
        onCloseDrawer={onCloseDrawer}
        onInspectDelivery={vi.fn()}
        onReplayDelivery={vi.fn()}
        onFilterDeliveriesByEvent={vi.fn()}
        onEndpointCreated={vi.fn()}
        onEndpointUpdated={vi.fn()}
        onNotify={onNotify}
        onEventSent={vi.fn()}
        onCancelComposer={vi.fn()}
        onDismissSecret={vi.fn()}
      />,
    );

    const rotateTrigger = screen.getByRole('button', { name: 'Rotate Secret' });
    rotateTrigger.focus();
    fireEvent.click(rotateTrigger);

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const overlapInput = within(dialog).getByLabelText('Overlap seconds');

    await waitFor(() => {
      expect(overlapInput).toHaveFocus();
    });

    // Escape closes the dialog without closing the underlying RightInspectorPanel drawer
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(onCloseDrawer).not.toHaveBeenCalled();
    expect(rotateTrigger).toHaveFocus();

    // Re-open dialog, validate bad input, then choose preset and rotate
    fireEvent.click(rotateTrigger);
    const reopenedDialog = await screen.findByRole('dialog');
    const reopenedInput = within(reopenedDialog).getByLabelText('Overlap seconds');

    fireEvent.change(reopenedInput, { target: { value: '700000' } });
    fireEvent.submit(reopenedInput.closest('form')!);
    expect(await within(reopenedDialog).findByRole('alert')).toHaveTextContent(
      '0 and 604800',
    );
    expect(reopenedInput).toHaveAttribute('aria-invalid', 'true');

    fireEvent.click(within(reopenedDialog).getByRole('button', { name: '1h (3600s)' }));
    expect(reopenedInput).toHaveValue(3600);

    fireEvent.click(within(reopenedDialog).getByRole('button', { name: 'Rotate Secret' }));

    const secretInput = await within(reopenedDialog).findByLabelText(
      'New endpoint signing secret',
    );
    const secretVal = (secretInput as HTMLInputElement).value;
    expect(secretVal.startsWith('whsec_')).toBe(true);
    expect(getMockEndpointSecretsMeta(ep.id)).toHaveLength(2);

    const copyBtn = within(reopenedDialog).getByRole('button', { name: 'Copy' });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(secretVal);
      expect(within(reopenedDialog).getByText('New signing secret copied to clipboard.')).toBeInTheDocument();
    });

    fireEvent.click(within(reopenedDialog).getByRole('button', { name: 'I have saved this secret' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(screen.queryByDisplayValue(secretVal)).not.toBeInTheDocument();
  });

  it('switches Node, Python, and Go standardwebhooks verify snippets via keyboard and copies them', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(
      <EndpointDetailSection
        endpoint={makeEndpoint()}
        onEndpointUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const nodeTab = screen.getByRole('tab', { name: 'Node.js' });
    const pythonTab = screen.getByRole('tab', { name: 'Python' });
    const goTab = screen.getByRole('tab', { name: 'Go' });

    expect(nodeTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('npm install standardwebhooks')).toBeInTheDocument();
    expect(screen.getByText(/import \{ Webhook \} from "standardwebhooks"/)).toBeInTheDocument();

    nodeTab.focus();
    fireEvent.keyDown(nodeTab, { key: 'ArrowRight' });
    expect(pythonTab).toHaveFocus();
    expect(pythonTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('pip install standardwebhooks')).toBeInTheDocument();
    expect(
      screen.getByText(/from standardwebhooks\.webhooks import Webhook/),
    ).toBeInTheDocument();

    fireEvent.keyDown(pythonTab, { key: 'ArrowRight' });
    expect(goTab).toHaveFocus();
    expect(goTab).toHaveAttribute('aria-selected', 'true');
    expect(
      screen.getByText('go get github.com/standard-webhooks/standard-webhooks/libraries/go'),
    ).toBeInTheDocument();
    expect(screen.getByText(/standardwebhooks\.NewWebhook/)).toBeInTheDocument();
    expect(screen.getByText(/wh\.Verify\(payload, r\.Header\)/)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: 'Copy Go verification snippet' }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining('standardwebhooks.NewWebhook'),
      );
      expect(screen.getByText('Go verification snippet copied.')).toBeInTheDocument();
    });
  });
});
