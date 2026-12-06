import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeStreamReconnectDelayMs,
  connectStreamWithBackoff,
  type StreamEventSourceLike,
} from './client';
import { INITIAL_STREAM_STATE, streamReducer, type StreamState } from './streamReducer';
import type { Delivery, Endpoint, Event } from './types';

function makeEndpoint(overrides: Partial<Endpoint> = {}): Endpoint {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    url: 'https://hooks.example.com/events',
    description: 'Primary receiver',
    event_types: ['order.created'],
    status: 'active',
    timeout_ms: 5000,
    created_at: '2026-12-06T10:00:00Z',
    circuit: {
      state: 'closed',
      consecutive_failures: 0,
      open_until: null,
    },
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: '22222222-2222-4222-8222-222222222221',
    event_id: '33333333-3333-4333-8333-333333333331',
    endpoint_id: '11111111-1111-4111-8111-111111111111',
    endpoint_url: 'https://hooks.example.com/events',
    state: 'pending',
    attempt_count: 0,
    max_attempts: 8,
    next_attempt_at: null,
    last_http_status: null,
    last_error_class: null,
    last_duration_ms: null,
    created_at: '2026-12-06T10:00:00Z',
    updated_at: '2026-12-06T10:00:00Z',
    ...overrides,
  };
}

describe('streamReducer (Task F5)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('handles delivery.updated with active filters and syncs selectedTarget', () => {
    const del = makeDelivery({ state: 'pending' });
    let state: StreamState = {
      ...INITIAL_STREAM_STATE,
      selectedTarget: { kind: 'delivery', item: del },
    };

    // Matching delivery prepends
    state = streamReducer(state, {
      type: 'stream/delivery.updated',
      delivery: del,
      filters: { endpointId: null, eventId: null, state: undefined },
      nowIso: '2026-12-06T10:00:01Z',
    });
    expect(state.deliveries).toHaveLength(1);

    // Update existing delivery and verify selectedTarget syncs
    const delivering = { ...del, state: 'delivering' as const };
    state = streamReducer(state, {
      type: 'stream/delivery.updated',
      delivery: delivering,
      filters: { endpointId: null, eventId: null, state: undefined },
      nowIso: '2026-12-06T10:00:02Z',
    });
    expect(state.deliveries[0].state).toBe('delivering');
    expect(
      state.selectedTarget?.kind === 'delivery' ? state.selectedTarget.item.state : null,
    ).toBe('delivering');

    // Removing when state filter no longer matches
    const succeeded = { ...del, state: 'succeeded' as const };
    state = streamReducer(state, {
      type: 'stream/delivery.updated',
      delivery: succeeded,
      filters: { endpointId: null, eventId: null, state: 'dead' },
      nowIso: '2026-12-06T10:00:03Z',
    });
    expect(state.deliveries).toHaveLength(0);
  });

  it('increments liveAttemptTick only when inspecting the matching delivery', () => {
    const del = makeDelivery();
    let state: StreamState = {
      ...INITIAL_STREAM_STATE,
      selectedTarget: { kind: 'delivery', item: del },
    };

    state = streamReducer(state, {
      type: 'stream/attempt.created',
      deliveryId: 'other-id',
      nowIso: '2026-12-06T10:00:01Z',
    });
    expect(state.liveAttemptTick).toBe(0);

    state = streamReducer(state, {
      type: 'stream/attempt.created',
      deliveryId: del.id,
      nowIso: '2026-12-06T10:00:02Z',
    });
    expect(state.liveAttemptTick).toBe(1);
  });

  it('mirrors endpoint circuit transitions and emits circuit open/close toast notices', () => {
    const ep = makeEndpoint();
    let state: StreamState = {
      ...INITIAL_STREAM_STATE,
      endpoints: [ep],
      selectedTarget: { kind: 'endpoint', item: ep },
    };

    // closed -> open
    state = streamReducer(state, {
      type: 'stream/endpoint.circuit',
      endpointId: ep.id,
      circuit: {
        state: 'open',
        consecutive_failures: 5,
        open_until: '2026-12-06T10:01:00Z',
      },
      nowIso: '2026-12-06T10:00:10Z',
    });
    expect(state.endpoints[0].status).toBe('paused');
    expect(
      state.selectedTarget?.kind === 'endpoint' ? state.selectedTarget.item.status : null,
    ).toBe('paused');
    expect(state.lastCircuitToast).toMatchObject({
      variant: 'warning',
      title: 'Circuit breaker opened',
    });

    // open -> half_open
    state = streamReducer(state, {
      type: 'stream/endpoint.circuit',
      endpointId: ep.id,
      circuit: {
        state: 'half_open',
        consecutive_failures: 5,
        open_until: null,
      },
      nowIso: '2026-12-06T10:01:00Z',
    });
    expect(state.endpoints[0].status).toBe('degraded');

    // half_open -> closed
    state = streamReducer(state, {
      type: 'stream/endpoint.circuit',
      endpointId: ep.id,
      circuit: {
        state: 'closed',
        consecutive_failures: 0,
        open_until: null,
      },
      nowIso: '2026-12-06T10:01:02Z',
    });
    expect(state.endpoints[0].status).toBe('active');
    expect(state.lastCircuitToast).toMatchObject({
      variant: 'success',
      title: 'Circuit breaker closed',
    });
  });

  it('handles event.created deduplication, stream status, and resync signal', () => {
    const ev: Event = {
      id: '33333333-3333-4333-8333-333333333331',
      type: 'order.created',
      data: { ok: true },
      created_at: '2026-12-06T10:00:00Z',
    };

    let state = streamReducer(INITIAL_STREAM_STATE, {
      type: 'stream/status',
      status: 'connected',
    });
    expect(state.sseStatus).toBe('connected');

    state = streamReducer(state, {
      type: 'stream/event.created',
      event: ev,
      nowIso: '2026-12-06T10:00:01Z',
    });
    state = streamReducer(state, {
      type: 'stream/event.created',
      event: ev,
      nowIso: '2026-12-06T10:00:02Z',
    });
    expect(state.events).toHaveLength(1);
    expect(state.events[0].delivery_counts.blocked).toBe(0);

    state = streamReducer(state, {
      type: 'stream/resync',
      nowIso: '2026-12-06T10:00:03Z',
    });
    expect(state.resyncSeq).toBe(1);
  });

  it('reconnects EventSource with exponential backoff and triggers resync after drop', () => {
    vi.useFakeTimers();

    expect(computeStreamReconnectDelayMs(0)).toBe(1000);
    expect(computeStreamReconnectDelayMs(1)).toBe(2000);
    expect(computeStreamReconnectDelayMs(2)).toBe(4000);
    expect(computeStreamReconnectDelayMs(10)).toBe(30_000);

    const sources: Array<
      StreamEventSourceLike & {
        listeners: Map<string, (ev: MessageEvent<string>) => void>;
        emitOpen: () => void;
        emitError: () => void;
        emitEvent: (type: string, data: unknown) => void;
        closed: boolean;
      }
    > = [];

    const createFakeEs = () => {
      const listeners = new Map<string, (ev: MessageEvent<string>) => void>();
      const es = {
        onopen: null as ((ev: globalThis.Event) => unknown) | null,
        onerror: null as ((ev: globalThis.Event) => unknown) | null,
        listeners,
        closed: false,
        addEventListener: (type: string, fn: (ev: MessageEvent<string>) => void) => {
          listeners.set(type, fn);
        },
        close: () => {
          es.closed = true;
        },
        emitOpen: () => {
          es.onopen?.(new Event('open'));
        },
        emitError: () => {
          es.onerror?.(new Event('error'));
        },
        emitEvent: (type: string, data: unknown) => {
          listeners.get(type)?.(
            new MessageEvent(type, { data: JSON.stringify(data) }),
          );
        },
      };
      sources.push(es);
      return es;
    };

    const statuses: string[] = [];
    let resyncCount = 0;

    const unsubscribe = connectStreamWithBackoff(createFakeEs, {
      onStatusChange: (status) => statuses.push(status),
      onResync: () => {
        resyncCount += 1;
      },
    });

    expect(sources).toHaveLength(1);
    sources[0].emitOpen();
    expect(statuses).toEqual(['connected']);

    // First drop -> 1000ms backoff
    sources[0].emitError();
    expect(sources[0].closed).toBe(true);
    expect(statuses).toEqual(['connected', 'reconnecting']);

    vi.advanceTimersByTime(999);
    expect(sources).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sources).toHaveLength(2);

    // Second drop before opening -> 2000ms backoff
    sources[1].emitError();
    vi.advanceTimersByTime(1999);
    expect(sources).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sources).toHaveLength(3);

    // Reconnect succeeds -> resets backoff and triggers resync
    sources[2].emitOpen();
    expect(statuses[statuses.length - 1]).toBe('connected');
    expect(resyncCount).toBe(1);

    // Explicit resync frame also triggers onResync
    sources[2].emitEvent('resync', {});
    expect(resyncCount).toBe(2);

    unsubscribe();
    expect(sources[2].closed).toBe(true);
    expect(statuses[statuses.length - 1]).toBe('closed');
  });
});
