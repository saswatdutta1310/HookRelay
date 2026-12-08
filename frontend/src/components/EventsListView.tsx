import {
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  Clock,
  Inbox,
  Send,
  ShieldBan,
  Skull,
} from 'lucide-react';
import type { EventListItem } from '../api/types';
import { formatTimestamp } from '../utils/format';

interface EventsListViewProps {
  events: EventListItem[];
  nextCursor: string | null;
  loading: boolean;
  loadingMore: boolean;
  selectedEventId: string | null;
  onSelectEvent: (event: EventListItem) => void;
  onViewEventDeliveries: (eventId: string) => void;
  onOpenSendEvent: () => void;
  onLoadMore: () => void;
}

export function EventsListView({
  events,
  nextCursor,
  loading,
  loadingMore,
  selectedEventId,
  onSelectEvent,
  onViewEventDeliveries,
  onOpenSendEvent,
  onLoadMore,
}: EventsListViewProps) {
  if (loading && events.length === 0) {
    return (
      <div className="space-y-2.5 p-4" aria-label="Loading events">
        {[1, 2, 3, 4].map((row) => (
          <div
            key={row}
            className="h-16 animate-pulse rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)]"
          />
        ))}
      </div>
    );
  }

  if (events.length === 0) {
    return (
      <div className="flex min-h-56 flex-col items-center justify-center px-6 py-12 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--hr-border)] bg-[var(--hr-panel)] text-[var(--hr-text-subtle)]">
          <Inbox className="h-5 w-5" aria-hidden="true" />
        </div>
        <h2 className="mt-3 text-sm font-semibold text-[var(--hr-text)]">
          No events found
        </h2>
        <p className="mt-1 max-w-sm text-xs text-[var(--hr-text-subtle)]">
          Send a JSON event to fan it out across matching active endpoints.
        </p>
        <button
          type="button"
          onClick={onOpenSendEvent}
          className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-slate-950"
        >
          <Send className="h-3.5 w-3.5" aria-hidden="true" />
          Send Event
        </button>
      </div>
    );
  }

  return (
    <div className="p-4">
      <div className="overflow-x-auto rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)]">
        <table aria-label="Events" className="w-full min-w-[44rem] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-[var(--hr-border)] bg-[var(--hr-panel-muted)] text-[11px] font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
              <th scope="col" className="px-3.5 py-2.5">
                Event Type
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                Delivery Counts
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                Payload
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                Created
              </th>
              <th scope="col" className="px-3.5 py-2.5 text-right">
                Deliveries
              </th>
              <th scope="col" className="w-8 px-2 py-2.5">
                <span className="sr-only">Inspect</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--hr-border)]">
            {events.map((event) => {
              const isSelected = selectedEventId === event.id;
              const counts = event.delivery_counts;
              const inFlight = counts.pending + counts.delivering + counts.retrying;
              const totalDeliveries =
                inFlight + counts.succeeded + counts.dead + counts.blocked;

              return (
                <tr
                  key={event.id}
                  onClick={() => onSelectEvent(event)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectEvent(event);
                    }
                  }}
                  tabIndex={0}
                  aria-selected={isSelected}
                  className={
                    isSelected
                      ? 'cursor-pointer bg-[var(--hr-accent-soft)]/50 transition-colors'
                      : 'cursor-pointer transition-colors hover:bg-[var(--hr-panel-muted)]'
                  }
                >
                  <td className="whitespace-nowrap px-3.5 py-2.5">
                    <div className="flex flex-col gap-0.5">
                      <span className="inline-flex w-fit rounded bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono font-semibold text-[var(--hr-text)]">
                        {event.type}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--hr-text-subtle)]">
                        {event.id.slice(0, 8)}
                      </span>
                    </div>
                  </td>

                  <td className="whitespace-nowrap px-3.5 py-2.5">
                    {totalDeliveries === 0 ? (
                      <span className="font-mono text-[11px] text-[var(--hr-text-subtle)]">
                        0 deliveries
                      </span>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          {counts.succeeded} ok
                        </span>
                        {inFlight > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] font-medium text-amber-700 dark:text-amber-300">
                            <Clock className="h-3 w-3" aria-hidden="true" />
                            {inFlight} active
                          </span>
                        )}
                        <span
                          className={
                            counts.dead > 0
                              ? 'inline-flex items-center gap-1 rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 font-mono text-[11px] font-medium text-rose-700 dark:text-rose-300'
                              : 'inline-flex items-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--hr-text-subtle)]'
                          }
                        >
                          <Skull className="h-3 w-3" aria-hidden="true" />
                          {counts.dead} dead
                        </span>
                        {counts.blocked > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-md border border-fuchsia-500/25 bg-fuchsia-500/10 px-2 py-0.5 font-mono text-[11px] font-medium text-fuchsia-700 dark:text-fuchsia-300">
                            <ShieldBan className="h-3 w-3" aria-hidden="true" />
                            {counts.blocked} blocked
                          </span>
                        )}
                      </div>
                    )}
                  </td>

                  <td className="max-w-xs truncate px-3.5 py-2.5 font-mono text-[11px] text-[var(--hr-text-muted)]">
                    {JSON.stringify(event.data)}
                  </td>

                  <td className="whitespace-nowrap px-3.5 py-2.5 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                    <time dateTime={event.created_at} title={event.created_at}>
                      {formatTimestamp(event.created_at)}
                    </time>
                  </td>

                  <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onViewEventDeliveries(event.id);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-1 text-[11px] font-medium text-[var(--hr-text)] transition-colors hover:border-[var(--hr-accent)] hover:text-[var(--hr-accent-text)]"
                    >
                      Filter ({totalDeliveries})
                      <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </td>

                  <td className="px-2 py-2.5 text-right">
                    <ChevronRight
                      className="h-4 w-4 text-[var(--hr-text-subtle)]"
                      aria-hidden="true"
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--hr-text-subtle)]">
        <span className="font-mono">
          Showing {events.length} {events.length === 1 ? 'event' : 'events'}
          {nextCursor ? ' · more available' : ' · end of list'}
        </span>
        {nextCursor && (
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loadingMore}
            className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-4 py-1.5 font-medium text-[var(--hr-text)] transition-colors hover:bg-[var(--hr-panel-muted)] disabled:opacity-50"
          >
            {loadingMore ? 'Loading more…' : 'Load more'}
          </button>
        )}
      </div>
    </div>
  );
}
