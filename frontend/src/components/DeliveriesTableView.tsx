import { useEffect, useState } from 'react';
import { ChevronRight, FilterX, Inbox, Loader2, RotateCcw, Send, Skull } from 'lucide-react';
import type {
  Delivery,
  DeliveryState,
  Endpoint,
  EventListItem,
  StatsResponse,
} from '../api/types';
import { formatCountdown, formatTimestamp } from '../utils/format';
import { DeliveryStateBadge, ErrorClassBadge } from './StatusBadge';

const STATE_OPTIONS: Array<DeliveryState | 'all'> = [
  'all',
  'pending',
  'delivering',
  'retrying',
  'succeeded',
  'dead',
  'blocked',
];

interface DeliveriesTableViewProps {
  deliveries: Delivery[];
  endpoints: Endpoint[];
  events: EventListItem[];
  stats: StatsResponse | null;
  blockedErrorDetails?: Record<string, string>;
  nextCursor: string | null;
  loading: boolean;
  loadingMore: boolean;
  replayingId: string | null;
  bulkReplaying: boolean;
  preparingBulkReplay?: boolean;
  deadLettersMode?: boolean;
  stateFilter: DeliveryState | 'all';
  endpointFilter: string | null;
  eventFilter: string | null;
  selectedDeliveryId: string | null;
  onChangeStateFilter: (state: DeliveryState | 'all') => void;
  onChangeEndpointFilter: (endpointId: string | null) => void;
  onChangeEventFilter: (eventId: string | null) => void;
  onClearAllFilters: () => void;
  onSelectDelivery: (delivery: Delivery) => void;
  onReplayDelivery: (deliveryId: string) => void;
  onRequestBulkReplayDead: () => void;
  onOpenSendEvent?: () => void;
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
  stats,
  blockedErrorDetails = {},
  nextCursor,
  loading,
  loadingMore,
  replayingId,
  bulkReplaying,
  preparingBulkReplay = false,
  deadLettersMode = false,
  stateFilter,
  endpointFilter,
  eventFilter,
  selectedDeliveryId,
  onChangeStateFilter,
  onChangeEndpointFilter,
  onChangeEventFilter,
  onClearAllFilters,
  onSelectDelivery,
  onReplayDelivery,
  onRequestBulkReplayDead,
  onOpenSendEvent,
  onLoadMore,
}: DeliveriesTableViewProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const eventsById = new Map(events.map((ev) => [ev.id, ev]));
  const endpointsById = new Map(endpoints.map((ep) => [ep.id, ep]));

  const hasCountdownRows = deliveries.some((d) => {
    if (d.state !== 'retrying' && d.state !== 'pending') return false;
    const ep = endpointsById.get(d.endpoint_id);
    if (ep?.circuit.state === 'open') {
      return ep.circuit.open_until !== null;
    }
    return d.next_attempt_at !== null;
  });

  useEffect(() => {
    if (!hasCountdownRows) return;
    const syncId = window.setTimeout(() => setNowMs(Date.now()), 0);
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearTimeout(syncId);
      window.clearInterval(intervalId);
    };
  }, [hasCountdownRows, deliveries]);
  const selectedEndpoint = endpointFilter
    ? endpoints.find((ep) => ep.id === endpointFilter)
    : undefined;
  const hasActiveFilters = deadLettersMode
    ? endpointFilter !== null || eventFilter !== null
    : stateFilter !== 'all' || endpointFilter !== null || eventFilter !== null;
  const eventFilterKnown = eventFilter ? eventsById.has(eventFilter) : true;

  // When deadLettersMode is active and no pagination cursor remains, deliveries.length is exact;
  // otherwise use global dead count when unfiltered or show the button whenever endpointFilter or deadCount > 0.
  const loadedDeadCount = deliveries.filter((d) => d.state === 'dead').length;
  const globalDeadCount = stats?.deliveries.dead ?? loadedDeadCount;
  const canShowReplayAllDead = endpointFilter
    ? !deadLettersMode || loadedDeadCount > 0 || nextCursor !== null
    : globalDeadCount > 0 || loadedDeadCount > 0;
  const bulkButtonBusy = bulkReplaying || preparingBulkReplay;

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-2.5 border-b border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-4 py-2.5 sm:px-5">
        {deadLettersMode ? (
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-700 dark:text-rose-300">
            <Skull className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Dead letters (state=dead)</span>
            <span className="font-mono text-[10px] tabular-nums opacity-80">
              {stats ? stats.deliveries.dead : loadedDeadCount}
            </span>
          </div>
        ) : (
          <div
            role="group"
            aria-label="Filter deliveries by state"
            className="inline-flex flex-wrap rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-0.5 text-xs"
          >
            {STATE_OPTIONS.map((state) => {
              const active = stateFilter === state;
              const count =
                stats && state !== 'all' ? stats.deliveries[state] : undefined;
              return (
                <button
                  key={state}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChangeStateFilter(state)}
                  className={
                    active
                      ? 'inline-flex items-center gap-1 rounded-md bg-[var(--hr-accent-soft)] px-2.5 py-1 font-medium text-[var(--hr-accent-text)]'
                      : 'inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]'
                  }
                >
                  <span>{state}</span>
                  {count !== undefined && (
                    <span className="font-mono text-[10px] tabular-nums opacity-75">
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <div className="flex items-center gap-1.5 text-xs">
          <label htmlFor="delivery-filter-endpoint" className="text-[var(--hr-text-subtle)]">
            Endpoint
          </label>
          <select
            id="delivery-filter-endpoint"
            value={endpointFilter ?? ''}
            onChange={(e) => onChangeEndpointFilter(e.target.value || null)}
            className="max-w-52 truncate rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)]"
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
            className="max-w-52 truncate rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)]"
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

        <div className="ml-auto flex items-center gap-2">
          {canShowReplayAllDead && (
            <button
              type="button"
              onClick={onRequestBulkReplayDead}
              disabled={bulkButtonBusy}
              title={
                selectedEndpoint
                  ? `Replay all dead deliveries for ${selectedEndpoint.url}`
                  : 'Replay all dead deliveries'
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-500/20 disabled:opacity-50 dark:text-rose-300"
            >
              {bulkButtonBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Replay all dead
              {endpointFilter && nextCursor === null && loadedDeadCount > 0
                ? ` (${loadedDeadCount})`
                : !endpointFilter && globalDeadCount > 0
                  ? ` (${globalDeadCount})`
                  : ''}
            </button>
          )}

          {hasActiveFilters && (
            <button
              type="button"
              onClick={onClearAllFilters}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text-muted)] transition-colors hover:text-[var(--hr-text)]"
            >
              <FilterX className="h-3.5 w-3.5" aria-hidden="true" />
              Clear filters
            </button>
          )}
        </div>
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
            {deadLettersMode ? (
              <Skull className="h-5 w-5" aria-hidden="true" />
            ) : (
              <Inbox className="h-5 w-5" aria-hidden="true" />
            )}
          </div>
          <h2 className="mt-3 text-sm font-semibold text-[var(--hr-text)]">
            {deadLettersMode
              ? 'No dead-lettered deliveries'
              : stateFilter === 'blocked'
                ? 'No blocked deliveries'
                : 'No deliveries found'}
          </h2>
          <p className="mt-1 max-w-sm text-xs text-[var(--hr-text-subtle)]">
            {hasActiveFilters && stateFilter !== 'blocked'
              ? 'No deliveries match the selected filters.'
              : stateFilter === 'blocked'
                ? 'Deliveries blocked by the SSRF egress guard appear here as terminal (not retried).'
                : deadLettersMode
                  ? 'Deliveries only enter dead letters after exhausting all retry attempts.'
                  : 'Send an event to active endpoints to queue asynchronous deliveries.'}
          </p>
          {hasActiveFilters ? (
            <button
              type="button"
              onClick={onClearAllFilters}
              className="mt-4 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)]"
            >
              Clear all filters
            </button>
          ) : (
            !deadLettersMode &&
            stateFilter === 'all' &&
            onOpenSendEvent && (
              <button
                type="button"
                onClick={onOpenSendEvent}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-slate-950"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                Send Event
              </button>
            )
          )}
        </div>
      ) : (
        <div className="p-4">
          <div className="overflow-x-auto rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)]">
            <table
              aria-label={deadLettersMode ? 'Dead letters' : 'Deliveries'}
              className="w-full min-w-[52rem] border-collapse text-left text-xs"
            >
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
                    Next / Updated
                  </th>
                  <th scope="col" className="px-3.5 py-2.5 text-right">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--hr-border)]">
                {deliveries.map((delivery) => {
                  const isSelected = selectedDeliveryId === delivery.id;
                  const linkedEvent = eventsById.get(delivery.event_id);
                  const linkedEndpoint = endpointsById.get(delivery.endpoint_id);
                  const isHeldCircuitOpen =
                    (delivery.state === 'pending' || delivery.state === 'retrying') &&
                    linkedEndpoint?.circuit.state === 'open';
                  const isReplaying = replayingId === delivery.id;
                  const showCountdown =
                    !isHeldCircuitOpen &&
                    (delivery.state === 'retrying' || delivery.state === 'pending') &&
                    delivery.next_attempt_at !== null;
                  return (
                    <tr
                      key={delivery.id}
                      onClick={() => onSelectDelivery(delivery)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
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
                        <div className="flex flex-wrap items-center gap-1.5">
                          <DeliveryStateBadge state={delivery.state} />
                          {isHeldCircuitOpen && (
                            <span className="inline-flex items-center rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-700 dark:text-amber-300">
                              {linkedEndpoint?.circuit.open_until
                                ? `held: circuit open until ${formatTimestamp(linkedEndpoint.circuit.open_until)}`
                                : 'held: circuit open'}
                            </span>
                          )}
                          {delivery.state === 'blocked' && (
                            <span className="inline-flex items-center rounded border border-fuchsia-500/30 bg-fuchsia-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-fuchsia-700 dark:text-fuchsia-300">
                              not retried
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="max-w-52 truncate px-3.5 py-2.5 font-mono font-medium text-[var(--hr-text)]">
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
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono tabular-nums text-[var(--hr-text-muted)]">
                        {delivery.last_http_status ?? '—'}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <ErrorClassBadge errorClass={delivery.last_error_class} />
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono tabular-nums text-[var(--hr-text-muted)]">
                        {delivery.attempt_count}/{delivery.max_attempts}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono tabular-nums text-[var(--hr-text-muted)]">
                        {delivery.last_duration_ms !== null
                          ? `${delivery.last_duration_ms}ms`
                          : '—'}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono text-[11px] tabular-nums text-[var(--hr-text-subtle)]">
                        {isHeldCircuitOpen ? (
                          <span
                            title={
                              linkedEndpoint?.circuit.open_until
                                ? `Circuit open until ${linkedEndpoint.circuit.open_until}`
                                : undefined
                            }
                            className="font-medium text-amber-700 dark:text-amber-300"
                          >
                            {linkedEndpoint?.circuit.open_until
                              ? `held: circuit open until ${formatTimestamp(linkedEndpoint.circuit.open_until)} (${formatCountdown(linkedEndpoint.circuit.open_until, nowMs)})`
                              : 'held: circuit open'}
                          </span>
                        ) : delivery.state === 'blocked' ? (
                          <span
                            title={blockedErrorDetails[delivery.id] ?? 'Blocked by SSRF policy (not retried)'}
                            className="inline-block max-w-60 truncate font-medium text-fuchsia-700 dark:text-fuchsia-300"
                          >
                            {blockedErrorDetails[delivery.id]
                              ? `not retried · ${blockedErrorDetails[delivery.id]}`
                              : 'not retried · SSRF policy blocked'}
                          </span>
                        ) : showCountdown && delivery.next_attempt_at ? (
                          <time
                            dateTime={delivery.next_attempt_at}
                            title={`Next attempt at ${delivery.next_attempt_at}`}
                            className={
                              delivery.state === 'retrying'
                                ? 'font-medium text-amber-700 dark:text-amber-300'
                                : 'text-[var(--hr-text-muted)]'
                            }
                          >
                            {delivery.state === 'retrying' ? 'retry ' : 'next '}
                            {formatCountdown(delivery.next_attempt_at, nowMs)}
                          </time>
                        ) : delivery.state === 'delivering' ? (
                          <span className="text-sky-700 dark:text-sky-300">in flight…</span>
                        ) : (
                          <time
                            dateTime={delivery.updated_at}
                            title={delivery.updated_at}
                          >
                            {formatTimestamp(delivery.updated_at)}
                          </time>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          {delivery.state === 'blocked' && (
                            <span className="font-mono text-[10px] text-[var(--hr-text-subtle)]">
                              not retried
                            </span>
                          )}
                          {delivery.state === 'dead' && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onReplayDelivery(delivery.id);
                              }}
                              disabled={isReplaying}
                              aria-label={`Replay delivery ${delivery.id}`}
                              className="inline-flex items-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-1 text-[11px] font-medium text-[var(--hr-text)] transition-colors hover:border-[var(--hr-accent)] hover:text-[var(--hr-accent-text)] disabled:opacity-50"
                            >
                              {isReplaying ? (
                                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                              ) : (
                                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                              )}
                              Replay
                            </button>
                          )}
                          <ChevronRight
                            className="h-4 w-4 text-[var(--hr-text-subtle)]"
                            aria-hidden="true"
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--hr-text-subtle)]">
            <span className="font-mono tabular-nums">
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
