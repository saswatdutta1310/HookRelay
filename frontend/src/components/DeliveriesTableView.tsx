import { ChevronRight, FilterX, Inbox } from 'lucide-react';
import type {
  Delivery,
  DeliveryState,
  Endpoint,
  EventListItem,
} from '../api/types';
import { formatTimestamp } from '../utils/format';
import { DeliveryStateBadge, ErrorClassBadge } from './StatusBadge';

interface DeliveriesTableViewProps {
  deliveries: Delivery[];
  endpoints: Endpoint[];
  events: EventListItem[];
  nextCursor: string | null;
  loading: boolean;
  loadingMore: boolean;
  stateFilter: DeliveryState | 'all';
  endpointFilter: string | null;
  eventFilter: string | null;
  selectedDeliveryId: string | null;
  onChangeStateFilter: (state: DeliveryState | 'all') => void;
  onChangeEndpointFilter: (endpointId: string | null) => void;
  onChangeEventFilter: (eventId: string | null) => void;
  onClearAllFilters: () => void;
  onSelectDelivery: (delivery: Delivery) => void;
  onLoadMore: () => void;
}

function formatEndpointOptionLabel(ep: Endpoint): string {
  const hostPath = ep.url.replace(/^https?:\/\//, '');
  return ep.description ? `${hostPath} (${ep.description})` : hostPath;
}

export function DeliveriesTableView({
  deliveries,
  endpoints,
  events,
  nextCursor,
  loading,
  loadingMore,
  stateFilter,
  endpointFilter,
  eventFilter,
  selectedDeliveryId,
  onChangeStateFilter,
  onChangeEndpointFilter,
  onChangeEventFilter,
  onClearAllFilters,
  onSelectDelivery,
  onLoadMore,
}: DeliveriesTableViewProps) {
  const eventsById = new Map(events.map((ev) => [ev.id, ev]));
  const hasActiveFilters =
    stateFilter !== 'all' || endpointFilter !== null || eventFilter !== null;
  const eventFilterKnown = eventFilter ? eventsById.has(eventFilter) : true;

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-2.5 border-b border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-5 py-2.5">
        <div
          role="group"
          aria-label="Filter deliveries by state"
          className="inline-flex rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-0.5 text-xs"
        >
          {(['all', 'succeeded', 'failed'] as const).map((state) => {
            const active = stateFilter === state;
            return (
              <button
                key={state}
                type="button"
                aria-pressed={active}
                onClick={() => onChangeStateFilter(state)}
                className={
                  active
                    ? 'rounded-md bg-[var(--hr-accent-soft)] px-2.5 py-1 font-medium text-[var(--hr-accent-text)]'
                    : 'rounded-md px-2.5 py-1 font-medium text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]'
                }
              >
                {state}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5 text-xs">
          <label htmlFor="delivery-filter-endpoint" className="text-[var(--hr-text-subtle)]">
            Endpoint
          </label>
          <select
            id="delivery-filter-endpoint"
            value={endpointFilter ?? ''}
            onChange={(e) => onChangeEndpointFilter(e.target.value || null)}
            className="max-w-56 truncate rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)]"
          >
            <option value="">All endpoints</option>
            {endpoints.map((ep) => (
              <option key={ep.id} value={ep.id}>
                {formatEndpointOptionLabel(ep)}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5 text-xs">
          <label htmlFor="delivery-filter-event" className="text-[var(--hr-text-subtle)]">
            Event
          </label>
          <select
            id="delivery-filter-event"
            value={eventFilter ?? ''}
            onChange={(e) => onChangeEventFilter(e.target.value || null)}
            className="max-w-56 truncate rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)]"
          >
            <option value="">All events</option>
            {!eventFilterKnown && eventFilter && (
              <option value={eventFilter}>event {eventFilter.slice(0, 8)}</option>
            )}
            {events.map((ev) => (
              <option key={ev.id} value={ev.id}>
                {ev.type} · {ev.id.slice(0, 8)}
              </option>
            ))}
          </select>
        </div>

        {hasActiveFilters && (
          <button
            type="button"
            onClick={onClearAllFilters}
            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text-muted)] transition-colors hover:text-[var(--hr-text)]"
          >
            <FilterX className="h-3.5 w-3.5" aria-hidden="true" />
            Clear filters
          </button>
        )}
      </div>

      {loading && deliveries.length === 0 ? (
        <div className="space-y-2 p-4" aria-label="Loading deliveries">
          {[1, 2, 3, 4, 5].map((row) => (
            <div
              key={row}
              className="h-12 animate-pulse rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)]"
            />
          ))}
        </div>
      ) : deliveries.length === 0 ? (
        <div className="flex min-h-56 flex-col items-center justify-center px-6 py-12 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--hr-border)] bg-[var(--hr-panel)] text-[var(--hr-text-subtle)]">
            <Inbox className="h-5 w-5" aria-hidden="true" />
          </div>
          <h2 className="mt-3 text-sm font-semibold text-[var(--hr-text)]">
            No deliveries found
          </h2>
          <p className="mt-1 max-w-sm text-xs text-[var(--hr-text-subtle)]">
            {hasActiveFilters
              ? 'No deliveries match the selected state, endpoint, or event filter.'
              : 'Send an event to active endpoints to see delivery attempts here.'}
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={onClearAllFilters}
              className="mt-4 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)]"
            >
              Clear all filters
            </button>
          )}
        </div>
      ) : (
        <div className="p-4">
          <div className="overflow-x-auto rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)]">
            <table aria-label="Deliveries" className="w-full min-w-[46rem] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--hr-border)] bg-[var(--hr-panel-muted)] text-[11px] font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
                  <th scope="col" className="px-3.5 py-2.5">
                    State
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Endpoint
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Event
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Status
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Error Class
                  </th>
                  <th scope="col" className="px-3.5 py-2.5 text-right">
                    Attempts
                  </th>
                  <th scope="col" className="px-3.5 py-2.5 text-right">
                    Duration
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Created
                  </th>
                  <th scope="col" className="w-8 px-2 py-2.5">
                    <span className="sr-only">Inspect</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--hr-border)]">
                {deliveries.map((delivery) => {
                  const isSelected = selectedDeliveryId === delivery.id;
                  const linkedEvent = eventsById.get(delivery.event_id);
                  return (
                    <tr
                      key={delivery.id}
                      onClick={() => onSelectDelivery(delivery)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectDelivery(delivery);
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
                        <DeliveryStateBadge state={delivery.state} />
                      </td>
                      <td className="max-w-56 truncate px-3.5 py-2.5 font-mono font-medium text-[var(--hr-text)]">
                        <span title={delivery.endpoint_url}>
                          {delivery.endpoint_url.replace(/^https?:\/\//, '')}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono text-[var(--hr-text-muted)]">
                        {linkedEvent ? (
                          <span>
                            {linkedEvent.type}{' '}
                            <span className="text-[var(--hr-text-subtle)]">
                              · {delivery.event_id.slice(0, 8)}
                            </span>
                          </span>
                        ) : (
                          delivery.event_id.slice(0, 8)
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono text-[var(--hr-text-muted)]">
                        {delivery.last_http_status ?? '—'}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <ErrorClassBadge errorClass={delivery.last_error_class} />
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono text-[var(--hr-text-muted)]">
                        {delivery.attempt_count}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono text-[var(--hr-text-muted)]">
                        {delivery.last_duration_ms}ms
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                        <time
                          dateTime={delivery.created_at}
                          title={delivery.created_at}
                        >
                          {formatTimestamp(delivery.created_at)}
                        </time>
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
              Showing {deliveries.length} {deliveries.length === 1 ? 'delivery' : 'deliveries'}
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
      )}
    </div>
  );
}
