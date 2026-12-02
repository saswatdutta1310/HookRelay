import { RefreshCw, AlertCircle, Inbox, ChevronRight, Plus, Send } from 'lucide-react';
import type {
  Delivery,
  DeliveryState,
  Endpoint,
  EventListItem,
} from '../api/types';
import type { NavSection } from './LeftNavPanel';
import {
  DeliveryStateBadge,
  EndpointStatusBadge,
  ErrorClassBadge,
} from './StatusBadge';

export type InspectorTarget =
  | { kind: 'delivery'; item: Delivery }
  | { kind: 'event'; item: EventListItem }
  | { kind: 'endpoint'; item: Endpoint }
  | { kind: 'register-endpoint' }
  | { kind: 'send-event' }
  | null;

interface CenterStreamPanelProps {
  section: NavSection;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onOpenRegisterEndpoint: () => void;
  onOpenSendEvent: () => void;
  deliveries: Delivery[];
  deliveriesCursor: string | null;
  onLoadMoreDeliveries: () => void;
  deliveryStateFilter: DeliveryState | 'all';
  onChangeDeliveryStateFilter: (state: DeliveryState | 'all') => void;
  selectedEndpointFilter: string | null;
  onClearEndpointFilter: () => void;
  events: EventListItem[];
  eventsCursor: string | null;
  onLoadMoreEvents: () => void;
  endpoints: Endpoint[];
  endpointsCursor: string | null;
  onLoadMoreEndpoints: () => void;
  selectedTarget: InspectorTarget;
  onSelectTarget: (target: InspectorTarget) => void;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function LoadingSkeleton() {
  return (
    <div className="space-y-2.5 p-4" aria-label="Loading">
      {[1, 2, 3, 4].map((row) => (
        <div
          key={row}
          className="h-18 animate-pulse rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)]"
        />
      ))}
    </div>
  );
}

export function CenterStreamPanel({
  section,
  loading,
  error,
  onRetry,
  onOpenRegisterEndpoint,
  onOpenSendEvent,
  deliveries,
  deliveriesCursor,
  onLoadMoreDeliveries,
  deliveryStateFilter,
  onChangeDeliveryStateFilter,
  selectedEndpointFilter,
  onClearEndpointFilter,
  events,
  eventsCursor,
  onLoadMoreEvents,
  endpoints,
  endpointsCursor,
  onLoadMoreEndpoints,
  selectedTarget,
  onSelectTarget,
}: CenterStreamPanelProps) {
  const activeEndpoint = selectedEndpointFilter
    ? endpoints.find((ep) => ep.id === selectedEndpointFilter)
    : undefined;

  const sectionTitle =
    section === 'deliveries'
      ? 'Deliveries Stream'
      : section === 'events'
        ? 'Events Log'
        : 'Registered Endpoints';

  const hasItems =
    section === 'deliveries'
      ? deliveries.length > 0
      : section === 'events'
        ? events.length > 0
        : endpoints.length > 0;

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--hr-bg)]">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hr-border)] bg-[var(--hr-panel)] px-5 py-3.5">
        <div className="min-w-0">
          <h1 className="text-base font-semibold tracking-tight text-[var(--hr-text)]">
            {sectionTitle}
          </h1>
          <p className="text-xs text-[var(--hr-text-subtle)]">
            {section === 'deliveries' &&
              'Synchronous M1 webhook delivery attempts across active endpoints.'}
            {section === 'events' &&
              'Ingested JSON events ordered newest first with fan-out outcome counts.'}
            {section === 'endpoints' &&
              'Webhook destinations eligible for synchronous event fan-out.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {section === 'deliveries' && (
            <div
              role="group"
              aria-label="Filter deliveries by state"
              className="inline-flex rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-0.5 text-xs"
            >
              {(['all', 'succeeded', 'failed'] as const).map((state) => {
                const active = deliveryStateFilter === state;
                return (
                  <button
                    key={state}
                    type="button"
                    onClick={() => onChangeDeliveryStateFilter(state)}
                    className={
                      active
                        ? 'rounded-md bg-[var(--hr-panel)] px-2.5 py-1 font-medium text-[var(--hr-text)] shadow-xs'
                        : 'rounded-md px-2.5 py-1 font-medium text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]'
                    }
                  >
                    {state}
                  </button>
                );
              })}
            </div>
          )}

          {section === 'events' && (
            <button
              type="button"
              onClick={onOpenSendEvent}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)] dark:text-slate-950"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              Send Event
            </button>
          )}

          {section === 'endpoints' && (
            <button
              type="button"
              onClick={onOpenRegisterEndpoint}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)] dark:text-slate-950"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Register Endpoint
            </button>
          )}

          <button
            type="button"
            onClick={onRetry}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-medium text-[var(--hr-text)] transition-colors hover:bg-[var(--hr-panel-muted)] disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>
      </header>

      {section === 'deliveries' && activeEndpoint && (
        <div className="flex items-center justify-between border-b border-[var(--hr-border)] bg-[var(--hr-accent-soft)] px-5 py-2 text-xs text-[var(--hr-accent-text)]">
          <span className="truncate">
            Filtered to endpoint:{' '}
            <strong className="font-mono">{activeEndpoint.url}</strong>
          </span>
          <button
            type="button"
            onClick={onClearEndpointFilter}
            className="ml-3 shrink-0 font-medium underline"
          >
            Clear filter
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="m-4 flex items-start justify-between gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3.5 text-xs text-rose-800 dark:text-rose-200"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">Failed to load data</p>
              <p className="mt-0.5 font-mono text-[11px] opacity-90">{error}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onRetry}
            className="shrink-0 rounded border border-rose-500/30 bg-[var(--hr-panel)] px-2.5 py-1 font-medium text-rose-700 hover:bg-rose-500/10 dark:text-rose-200"
          >
            Retry
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading && !hasItems ? (
          <LoadingSkeleton />
        ) : !hasItems ? (
          <div className="flex h-full min-h-56 flex-col items-center justify-center px-6 py-12 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--hr-border)] bg-[var(--hr-panel)] text-[var(--hr-text-subtle)]">
              <Inbox className="h-5 w-5" aria-hidden="true" />
            </div>
            <h2 className="mt-3 text-sm font-semibold text-[var(--hr-text)]">
              No {section} found
            </h2>
            <p className="mt-1 max-w-sm text-xs text-[var(--hr-text-subtle)]">
              {section === 'deliveries' && (deliveryStateFilter !== 'all' || selectedEndpointFilter)
                ? 'Try clearing your active delivery filters to see all recorded attempts.'
                : section === 'endpoints'
                  ? 'Register your first HTTP/HTTPS webhook endpoint to start receiving events.'
                  : 'No records match the current query yet.'}
            </p>
            {section === 'events' && (
              <button
                type="button"
                onClick={onOpenSendEvent}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)] dark:text-slate-950"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                Send Event
              </button>
            )}

          {section === 'endpoints' && (
              <button
                type="button"
                onClick={onOpenRegisterEndpoint}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)] dark:text-slate-950"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Register Endpoint
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-2 p-4">
            {section === 'deliveries' &&
              deliveries.map((delivery) => {
                const isSelected =
                  selectedTarget?.kind === 'delivery' &&
                  selectedTarget.item.id === delivery.id;
                return (
                  <button
                    key={delivery.id}
                    type="button"
                    onClick={() => onSelectTarget({ kind: 'delivery', item: delivery })}
                    className={
                      isSelected
                        ? 'flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--hr-accent)] bg-[var(--hr-panel)] p-3.5 text-left shadow-xs'
                        : 'flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-3.5 text-left transition-colors hover:border-[var(--hr-border-strong)]'
                    }
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <DeliveryStateBadge state={delivery.state} />
                        <ErrorClassBadge errorClass={delivery.last_error_class} />
                        <span className="font-mono text-xs text-[var(--hr-text-subtle)]">
                          HTTP {delivery.last_http_status ?? '—'}
                        </span>
                        <span className="font-mono text-xs text-[var(--hr-text-subtle)]">
                          {delivery.last_duration_ms}ms
                        </span>
                      </div>
                      <p className="mt-1.5 truncate font-mono text-xs font-medium text-[var(--hr-text)]">
                        {delivery.endpoint_url}
                      </p>
                      <p className="mt-1 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                        event {delivery.event_id.slice(0, 8)} · {formatTimestamp(delivery.created_at)}
                      </p>
                    </div>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-[var(--hr-text-subtle)]"
                      aria-hidden="true"
                    />
                  </button>
                );
              })}

            {section === 'events' &&
              events.map((event) => {
                const isSelected =
                  selectedTarget?.kind === 'event' && selectedTarget.item.id === event.id;
                return (
                  <button
                    key={event.id}
                    type="button"
                    onClick={() => onSelectTarget({ kind: 'event', item: event })}
                    className={
                      isSelected
                        ? 'flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--hr-accent)] bg-[var(--hr-panel)] p-3.5 text-left shadow-xs'
                        : 'flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-3.5 text-left transition-colors hover:border-[var(--hr-border-strong)]'
                    }
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-xs font-semibold text-[var(--hr-text)]">
                          {event.type}
                        </span>
                        <span className="font-mono text-xs text-emerald-700 dark:text-emerald-300">
                          {event.delivery_counts.succeeded} ok
                        </span>
                        <span className="font-mono text-xs text-rose-700 dark:text-rose-300">
                          {event.delivery_counts.failed} failed
                        </span>
                      </div>
                      <p className="mt-1.5 truncate font-mono text-[11px] text-[var(--hr-text-subtle)]">
                        {JSON.stringify(event.data)}
                      </p>
                      <p className="mt-1 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                        {event.id.slice(0, 8)} · {formatTimestamp(event.created_at)}
                      </p>
                    </div>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-[var(--hr-text-subtle)]"
                      aria-hidden="true"
                    />
                  </button>
                );
              })}

            {section === 'endpoints' &&
              endpoints.map((endpoint) => {
                const isSelected =
                  selectedTarget?.kind === 'endpoint' &&
                  selectedTarget.item.id === endpoint.id;
                return (
                  <button
                    key={endpoint.id}
                    type="button"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => onSelectTarget({ kind: 'endpoint', item: endpoint })}
                    className={
                      isSelected
                        ? 'flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--hr-accent)] bg-[var(--hr-panel)] p-3.5 text-left shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)]'
                        : 'flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-3.5 text-left transition-colors hover:border-[var(--hr-border-strong)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)]'
                    }
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <EndpointStatusBadge status={endpoint.status} />
                          <span className="font-mono text-xs text-[var(--hr-text-subtle)]">
                            timeout {endpoint.timeout_ms}ms
                          </span>
                        </div>
                        <time
                          dateTime={endpoint.created_at}
                          title={endpoint.created_at}
                          className="font-mono text-[11px] text-[var(--hr-text-subtle)]"
                        >
                          {formatTimestamp(endpoint.created_at)}
                        </time>
                      </div>
                      <p className="mt-1.5 truncate font-mono text-xs font-medium text-[var(--hr-text)]">
                        {endpoint.url}
                      </p>
                      <p className="mt-1 truncate text-xs text-[var(--hr-text-subtle)]">
                        {endpoint.description || 'No description'} ·{' '}
                        {endpoint.event_types.length === 0
                          ? 'All event types'
                          : endpoint.event_types.join(', ')}
                      </p>
                    </div>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-[var(--hr-text-subtle)]"
                      aria-hidden="true"
                    />
                  </button>
                );
              })}

            {((section === 'deliveries' && deliveriesCursor) ||
              (section === 'events' && eventsCursor) ||
              (section === 'endpoints' && endpointsCursor)) && (
              <div className="pt-2 text-center">
                <button
                  type="button"
                  onClick={
                    section === 'deliveries'
                      ? onLoadMoreDeliveries
                      : section === 'events'
                        ? onLoadMoreEvents
                        : onLoadMoreEndpoints
                  }
                  disabled={loading}
                  className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-4 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)] disabled:opacity-50"
                >
                  Load more
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
