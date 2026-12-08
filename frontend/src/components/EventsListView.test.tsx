import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { EventListItem } from '../api/types';
import { EventsListView } from './EventsListView';

function makeEvent(overrides: Partial<EventListItem> = {}): EventListItem {
  return {
    id: '00000000-0000-4000-8000-000000000111',
    type: 'order.created',
    data: { order_id: 'ord_1' },
    created_at: '2026-12-08T12:00:00.000Z',
    delivery_counts: {
      pending: 0,
      delivering: 0,
      retrying: 1,
      succeeded: 2,
      dead: 1,
      blocked: 1,
    },
    ...overrides,
  };
}

describe('EventsListView', () => {
  it('renders an actionable empty state when no events exist', () => {
    const onOpenSendEvent = vi.fn();
    render(
      <EventsListView
        events={[]}
        nextCursor={null}
        loading={false}
        loadingMore={false}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
        onViewEventDeliveries={vi.fn()}
        onOpenSendEvent={onOpenSendEvent}
        onLoadMore={vi.fn()}
      />,
    );

    expect(screen.getByText('No events found')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send Event' }));
    expect(onOpenSendEvent).toHaveBeenCalledTimes(1);
  });

  it('shows blocked counts and keeps keyboard row selection separate from child Filter button', () => {
    const ev = makeEvent();
    const onSelectEvent = vi.fn();
    const onViewEventDeliveries = vi.fn();

    render(
      <EventsListView
        events={[ev]}
        nextCursor={null}
        loading={false}
        loadingMore={false}
        selectedEventId={null}
        onSelectEvent={onSelectEvent}
        onViewEventDeliveries={onViewEventDeliveries}
        onOpenSendEvent={vi.fn()}
        onLoadMore={vi.fn()}
      />,
    );

    expect(screen.getByText('2 ok')).toBeInTheDocument();
    expect(screen.getByText('1 active')).toBeInTheDocument();
    expect(screen.getByText('1 dead')).toBeInTheDocument();
    expect(screen.getByText('1 blocked')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Filter \(5\)/i })).toBeInTheDocument();

    const row = screen.getByRole('row', { name: /order\.created/i });
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(onSelectEvent).toHaveBeenCalledWith(ev);

    const filterBtn = screen.getByRole('button', { name: /Filter \(5\)/i });
    fireEvent.keyDown(filterBtn, { key: 'Enter' });
    expect(onSelectEvent).toHaveBeenCalledTimes(1);
    fireEvent.click(filterBtn);
    expect(onViewEventDeliveries).toHaveBeenCalledWith(ev.id);
  });
});
