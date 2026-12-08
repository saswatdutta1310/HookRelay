import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Delivery, Endpoint } from '../api/types';
import { DeliveriesTableView } from './DeliveriesTableView';

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    event_id: '00000000-0000-4000-8000-000000000010',
    endpoint_id: '00000000-0000-4000-8000-000000000020',
    endpoint_url: 'http://localhost:9000/r/demo',
    state: 'retrying',
    attempt_count: 2,
    max_attempts: 8,
    next_attempt_at: '2026-12-05T10:00:05.000Z',
    last_http_status: 503,
    last_error_class: 'http_5xx',
    last_duration_ms: 42,
    created_at: '2026-12-05T09:59:00.000Z',
    updated_at: '2026-12-05T09:59:55.000Z',
    ...overrides,
  };
}

describe('DeliveriesTableView live countdowns', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ticks retrying and pending next_attempt_at countdowns every second until due now', () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-05T10:00:00.000Z');
    vi.setSystemTime(baseMs);

    const retrying = makeDelivery({
      id: '00000000-0000-4000-8000-000000000001',
      state: 'retrying',
      next_attempt_at: new Date(baseMs + 5000).toISOString(),
    });
    const pending = makeDelivery({
      id: '00000000-0000-4000-8000-000000000002',
      state: 'pending',
      attempt_count: 0,
      last_http_status: null,
      last_error_class: null,
      last_duration_ms: null,
      next_attempt_at: new Date(baseMs + 2000).toISOString(),
    });

    render(
      <DeliveriesTableView
        deliveries={[retrying, pending]}
        endpoints={[]}
        events={[]}
        stats={null}
        nextCursor={null}
        loading={false}
        loadingMore={false}
        replayingId={null}
        bulkReplaying={false}
        stateFilter="all"
        endpointFilter={null}
        eventFilter={null}
        selectedDeliveryId={null}
        onChangeStateFilter={vi.fn()}
        onChangeEndpointFilter={vi.fn()}
        onChangeEventFilter={vi.fn()}
        onClearAllFilters={vi.fn()}
        onSelectDelivery={vi.fn()}
        onReplayDelivery={vi.fn()}
        onRequestBulkReplayDead={vi.fn()}
        onLoadMore={vi.fn()}
      />,
    );

    expect(screen.getByText('retry in 5s')).toBeInTheDocument();
    expect(screen.getByText('next in 2s')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    expect(screen.getByText('retry in 3s')).toBeInTheDocument();
    expect(screen.getByText('next due now')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    expect(screen.getByText('retry due now')).toBeInTheDocument();
  });

  it('shows blocked (not retried + error_detail) and held: circuit open until X with live countdown', () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-06T12:00:00.000Z');
    vi.setSystemTime(baseMs);

    const openUntil = new Date(baseMs + 15_000).toISOString();
    const openEndpoint: Endpoint = {
      id: '00000000-0000-4000-8000-000000000021',
      url: 'https://paused.example.com/hook',
      description: 'Paused receiver',
      event_types: [],
      status: 'paused',
      timeout_ms: 5000,
      created_at: '2026-12-06T11:00:00.000Z',
      circuit: {
        state: 'open',
        consecutive_failures: 5,
        open_until: openUntil,
      },
    };

    const heldDelivery = makeDelivery({
      id: '00000000-0000-4000-8000-000000000003',
      endpoint_id: openEndpoint.id,
      endpoint_url: openEndpoint.url,
      state: 'pending',
      attempt_count: 0,
      next_attempt_at: null,
    });

    const blockedDelivery = makeDelivery({
      id: '00000000-0000-4000-8000-000000000004',
      endpoint_url: 'https://rebind-attack.example/metadata',
      state: 'blocked',
      attempt_count: 1,
      last_http_status: null,
      last_error_class: 'blocked',
      next_attempt_at: null,
    });

    render(
      <DeliveriesTableView
        deliveries={[heldDelivery, blockedDelivery]}
        endpoints={[openEndpoint]}
        events={[]}
        stats={null}
        blockedErrorDetails={{
          [blockedDelivery.id]:
            'Blocked resolved IP 169.254.169.254: cloud metadata endpoint',
        }}
        nextCursor={null}
        loading={false}
        loadingMore={false}
        replayingId={null}
        bulkReplaying={false}
        stateFilter="all"
        endpointFilter={null}
        eventFilter={null}
        selectedDeliveryId={null}
        onChangeStateFilter={vi.fn()}
        onChangeEndpointFilter={vi.fn()}
        onChangeEventFilter={vi.fn()}
        onClearAllFilters={vi.fn()}
        onSelectDelivery={vi.fn()}
        onReplayDelivery={vi.fn()}
        onRequestBulkReplayDead={vi.fn()}
        onLoadMore={vi.fn()}
      />,
    );

    expect(screen.getAllByText(/held: circuit open until/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/\(in 15s\)/)).toBeInTheDocument();
    expect(screen.getAllByText('not retried').length).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText(
        /not retried · Blocked resolved IP 169\.254\.169\.254: cloud metadata endpoint/,
      ),
    ).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText(/\(in 10s\)/)).toBeInTheDocument();
  });

  it('renders actionable empty states and keeps row keyboard selection separate from child Replay button', () => {
    const onOpenSendEvent = vi.fn();
    const { rerender } = render(
      <DeliveriesTableView
        deliveries={[]}
        endpoints={[]}
        events={[]}
        stats={null}
        nextCursor={null}
        loading={false}
        loadingMore={false}
        replayingId={null}
        bulkReplaying={false}
        stateFilter="all"
        endpointFilter={null}
        eventFilter={null}
        selectedDeliveryId={null}
        onChangeStateFilter={vi.fn()}
        onChangeEndpointFilter={vi.fn()}
        onChangeEventFilter={vi.fn()}
        onClearAllFilters={vi.fn()}
        onSelectDelivery={vi.fn()}
        onReplayDelivery={vi.fn()}
        onRequestBulkReplayDead={vi.fn()}
        onOpenSendEvent={onOpenSendEvent}
        onLoadMore={vi.fn()}
      />,
    );

    expect(screen.getByText('No deliveries found')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send Event' }));
    expect(onOpenSendEvent).toHaveBeenCalledTimes(1);

    const deadDelivery = makeDelivery({
      id: '00000000-0000-4000-8000-000000000099',
      state: 'dead',
      attempt_count: 8,
      next_attempt_at: null,
    });
    const onSelectDelivery = vi.fn();
    const onReplayDelivery = vi.fn();

    rerender(
      <DeliveriesTableView
        deliveries={[deadDelivery]}
        endpoints={[]}
        events={[]}
        stats={null}
        nextCursor={null}
        loading={false}
        loadingMore={false}
        replayingId={null}
        bulkReplaying={false}
        deadLettersMode={true}
        stateFilter="dead"
        endpointFilter={null}
        eventFilter={null}
        selectedDeliveryId={null}
        onChangeStateFilter={vi.fn()}
        onChangeEndpointFilter={vi.fn()}
        onChangeEventFilter={vi.fn()}
        onClearAllFilters={vi.fn()}
        onSelectDelivery={onSelectDelivery}
        onReplayDelivery={onReplayDelivery}
        onRequestBulkReplayDead={vi.fn()}
        onLoadMore={vi.fn()}
      />,
    );

    const row = screen.getByRole('row', { name: /localhost:9000\/r\/demo/i });
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(onSelectDelivery).toHaveBeenCalledWith(deadDelivery);

    const replayBtn = screen.getByRole('button', {
      name: `Replay delivery ${deadDelivery.id}`,
    });
    fireEvent.keyDown(replayBtn, { key: 'Enter' });
    expect(onSelectDelivery).toHaveBeenCalledTimes(1);
    fireEvent.click(replayBtn);
    expect(onReplayDelivery).toHaveBeenCalledWith(deadDelivery.id);
  });
});
