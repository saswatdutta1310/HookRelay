import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Delivery } from '../api/types';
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
});
