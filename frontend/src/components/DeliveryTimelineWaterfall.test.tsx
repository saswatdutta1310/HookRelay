import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Attempt, Delivery } from '../api/types';
import { DeliveryTimelineWaterfall } from './DeliveryTimelineWaterfall';

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    event_id: '00000000-0000-4000-8000-000000000201',
    endpoint_id: '00000000-0000-4000-8000-000000000301',
    endpoint_url: 'http://localhost:9000/r/demo',
    state: 'retrying',
    attempt_count: 2,
    max_attempts: 8,
    next_attempt_at: '2026-12-05T10:00:10.000Z',
    last_http_status: 503,
    last_error_class: 'http_5xx',
    last_duration_ms: 120,
    created_at: '2026-12-05T09:59:00.000Z',
    updated_at: '2026-12-05T09:59:55.000Z',
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<Attempt> = {}): Attempt {
  return {
    id: '00000000-0000-4000-8000-000000000401',
    delivery_id: '00000000-0000-4000-8000-000000000101',
    attempt_no: 1,
    started_at: '2026-12-05T09:59:00.000Z',
    duration_ms: 100,
    http_status: 503,
    error_class: 'http_5xx',
    error_detail: null,
    response_snippet: '{"error":"unavailable"}',
    next_retry_at: '2026-12-05T09:59:05.100Z',
    ...overrides,
  };
}

describe('DeliveryTimelineWaterfall', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders loading skeleton while attempts are loading', () => {
    render(
      <DeliveryTimelineWaterfall
        delivery={makeDelivery({ state: 'pending', attempt_count: 0, next_attempt_at: null })}
        attempts={[]}
        loading={true}
        replayingId={null}
        onReplayDelivery={vi.fn()}
      />,
    );

    expect(screen.getByText('Timeline (…)')).toBeInTheDocument();
  });

  it('renders empty state when a settled delivery has zero attempts', () => {
    render(
      <DeliveryTimelineWaterfall
        delivery={makeDelivery({ state: 'succeeded', attempt_count: 0, next_attempt_at: null })}
        attempts={[]}
        loading={false}
        replayingId={null}
        onReplayDelivery={vi.fn()}
      />,
    );

    expect(screen.getByText('No delivery attempts recorded yet.')).toBeInTheDocument();
  });

  it('renders attempt bars, backoff gaps, and selects an attempt when clicked', () => {
    const onSelectAttempt = vi.fn();
    const attempt1 = makeAttempt({
      id: '00000000-0000-4000-8000-000000000401',
      attempt_no: 1,
      started_at: '2026-12-05T09:59:00.000Z',
      duration_ms: 200,
      http_status: 503,
      error_class: 'http_5xx',
      next_retry_at: '2026-12-05T09:59:04.200Z',
    });
    const attempt2 = makeAttempt({
      id: '00000000-0000-4000-8000-000000000402',
      attempt_no: 2,
      started_at: '2026-12-05T09:59:04.300Z',
      duration_ms: 500,
      http_status: null,
      error_class: 'timeout',
      next_retry_at: null,
    });
    const attempt3 = makeAttempt({
      id: '00000000-0000-4000-8000-000000000403',
      attempt_no: 3,
      started_at: '2026-12-05T09:59:14.800Z',
      duration_ms: 80,
      http_status: 200,
      error_class: 'none',
      next_retry_at: null,
    });

    render(
      <DeliveryTimelineWaterfall
        delivery={makeDelivery({
          state: 'succeeded',
          attempt_count: 3,
          next_attempt_at: null,
          last_http_status: 200,
          last_error_class: 'none',
        })}
        attempts={[attempt1, attempt2, attempt3]}
        loading={false}
        replayingId={null}
        selectedAttemptId={attempt2.id}
        onSelectAttempt={onSelectAttempt}
        onReplayDelivery={vi.fn()}
      />,
    );

    expect(screen.getByText('Timeline (3)')).toBeInTheDocument();
    expect(screen.getByText('Backoff gap: 4s')).toBeInTheDocument();
    expect(screen.getByText('Backoff gap: 10s')).toBeInTheDocument();
    expect(screen.getByText('Server error (5xx)')).toBeInTheDocument();
    expect(screen.getByText('Timed out')).toBeInTheDocument();
    expect(screen.getByText('Delivered')).toBeInTheDocument();
    expect(screen.getByText('HTTP 503')).toBeInTheDocument();
    expect(screen.getByText('HTTP 200')).toBeInTheDocument();

    const attempt1Button = screen.getByRole('button', {
      name: /Attempt 1, 200 milliseconds, Server error \(5xx\)/,
    });
    fireEvent.click(attempt1Button);
    expect(onSelectAttempt).toHaveBeenCalledWith(attempt1.id);
  });

  it('ticks live scheduled retry marker countdown and shows delivering in-flight banner', () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-05T10:00:00.000Z');
    vi.setSystemTime(baseMs);

    const attempt1 = makeAttempt({
      started_at: '2026-12-05T09:59:55.000Z',
      duration_ms: 100,
      next_retry_at: '2026-12-05T10:00:05.000Z',
    });

    const { rerender } = render(
      <DeliveryTimelineWaterfall
        delivery={makeDelivery({
          state: 'retrying',
          attempt_count: 1,
          next_attempt_at: new Date(baseMs + 5000).toISOString(),
        })}
        attempts={[attempt1]}
        loading={false}
        replayingId={null}
        onReplayDelivery={vi.fn()}
      />,
    );

    expect(screen.getByText('next attempt in 5s')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText('next attempt in 2s')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText('next attempt due now')).toBeInTheDocument();

    rerender(
      <DeliveryTimelineWaterfall
        delivery={makeDelivery({
          state: 'delivering',
          attempt_count: 1,
          next_attempt_at: null,
        })}
        attempts={[attempt1]}
        loading={false}
        replayingId={null}
        onReplayDelivery={vi.fn()}
      />,
    );

    expect(screen.getByText('Attempt #2 currently in flight…')).toBeInTheDocument();
  });

  it('renders dead end state with replay button and switches to accessible text list mode', () => {
    const onReplayDelivery = vi.fn();
    const delivery = makeDelivery({
      state: 'dead',
      attempt_count: 8,
      max_attempts: 8,
      next_attempt_at: null,
    });
    const attempt1 = makeAttempt({
      id: '00000000-0000-4000-8000-000000000501',
      attempt_no: 1,
      started_at: '2026-12-05T09:59:00.000Z',
      duration_ms: 250,
      next_retry_at: '2026-12-05T09:59:02.250Z',
    });
    const attempt2 = makeAttempt({
      id: '00000000-0000-4000-8000-000000000502',
      attempt_no: 2,
      started_at: '2026-12-05T09:59:02.300Z',
      duration_ms: 150,
      next_retry_at: null,
    });

    const { rerender } = render(
      <DeliveryTimelineWaterfall
        delivery={delivery}
        attempts={[attempt1, attempt2]}
        loading={false}
        replayingId={null}
        onReplayDelivery={onReplayDelivery}
      />,
    );

    expect(screen.getByText('dead: attempts exhausted')).toBeInTheDocument();
    expect(screen.getByText('8 of 8 attempts failed.')).toBeInTheDocument();

    // Screen-reader text alternative is always present in DOM.
    const textAltList = screen.getByRole('list', {
      name: 'Delivery timeline text alternative',
    });
    expect(within(textAltList).getByText(/Attempt #1: 250 ms/)).toBeInTheDocument();
    expect(within(textAltList).getByText(/Backoff gap before next attempt: 2s\./)).toBeInTheDocument();
    expect(within(textAltList).getByText(/Attempt #2: 150 ms/)).toBeInTheDocument();
    expect(within(textAltList).getByText(/End state: dead: attempts exhausted/)).toBeInTheDocument();

    const replayBtn = screen.getByRole('button', { name: 'Replay' });
    fireEvent.click(replayBtn);
    expect(onReplayDelivery).toHaveBeenCalledWith(delivery.id);

    // Toggle to Text list mode
    const waterfallToggle = screen.getByRole('button', { name: 'Waterfall' });
    const textToggle = screen.getByRole('button', { name: 'Text list' });
    expect(waterfallToggle).toHaveAttribute('aria-pressed', 'true');
    expect(textToggle).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(textToggle);
    expect(textToggle).toHaveAttribute('aria-pressed', 'true');
    expect(waterfallToggle).toHaveAttribute('aria-pressed', 'false');

    // Replay button remains accessible in text mode and disables when replayingId matches
    const textReplayBtn = screen.getByRole('button', { name: 'Replay' });
    fireEvent.click(textReplayBtn);
    expect(onReplayDelivery).toHaveBeenCalledTimes(2);

    rerender(
      <DeliveryTimelineWaterfall
        delivery={delivery}
        attempts={[attempt1, attempt2]}
        loading={false}
        replayingId={delivery.id}
        onReplayDelivery={onReplayDelivery}
      />,
    );
    expect(screen.getByRole('button', { name: 'Replay' })).toBeDisabled();
  });

  it('renders blocked (not retried + error_detail) and held: circuit open until X in timeline and text list', () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-06T12:00:00.000Z');
    vi.setSystemTime(baseMs);
    const openUntil = new Date(baseMs + 25_000).toISOString();

    const blockedAttempt = makeAttempt({
      attempt_no: 1,
      http_status: null,
      error_class: 'blocked',
      error_detail: 'Blocked resolved IP 169.254.169.254: cloud metadata endpoint',
      next_retry_at: null,
    });

    const { rerender } = render(
      <DeliveryTimelineWaterfall
        delivery={makeDelivery({
          state: 'blocked',
          attempt_count: 1,
          last_http_status: null,
          last_error_class: 'blocked',
          next_attempt_at: null,
        })}
        attempts={[blockedAttempt]}
        loading={false}
        replayingId={null}
        onReplayDelivery={vi.fn()}
      />,
    );

    expect(
      screen.getByText('blocked: not retried (SSRF egress policy)'),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText(
        'Blocked resolved IP 169.254.169.254: cloud metadata endpoint',
      ).length,
    ).toBeGreaterThanOrEqual(1);

    rerender(
      <DeliveryTimelineWaterfall
        delivery={makeDelivery({
          state: 'pending',
          attempt_count: 0,
          next_attempt_at: null,
        })}
        attempts={[]}
        endpoint={{
          id: '00000000-0000-4000-8000-000000000301',
          url: 'http://localhost:9000/r/demo',
          description: 'Paused demo',
          event_types: [],
          status: 'paused',
          timeout_ms: 5000,
          created_at: '2026-12-06T11:00:00.000Z',
          circuit: {
            state: 'open',
            consecutive_failures: 5,
            open_until: openUntil,
          },
        }}
        loading={false}
        replayingId={null}
        onReplayDelivery={vi.fn()}
      />,
    );

    expect(
      screen.getAllByText(/held: circuit open until .* \(in 25s\)/).length,
    ).toBeGreaterThanOrEqual(2);

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(
      screen.getAllByText(/held: circuit open until .* \(in 20s\)/).length,
    ).toBeGreaterThanOrEqual(2);
  });
});
