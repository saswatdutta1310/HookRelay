import { AlertCircle, ChevronRight, Inbox, Plus, RefreshCw, Send } from 'lucide-react';
import type {
  ApiKeyRecord,
  CreateApiKeyResponse,
  CreateEndpointResponse,
  Delivery,
  DeliveryState,
  Endpoint,
  EventListItem,
  StatsResponse,
} from '../api/types';
import { formatTimestamp } from '../utils/format';
import { ApiKeysPanel } from './ApiKeysPanel';
import { AttackLabPanel } from './AttackLabPanel';
import { DeliveriesTableView } from './DeliveriesTableView';
import { CircuitStateBadge } from './EndpointDetailSection';
import { EventsListView } from './EventsListView';
import { LabPanel } from './LabPanel';
import type { NavSection } from './LeftNavPanel';
import { StatsBar } from './StatsBar';
import { EndpointStatusBadge } from './StatusBadge';
import type { ToastVariant } from './ToastRegion';
import { VerifyPlaygroundPanel } from './VerifyPlaygroundPanel';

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
  refreshing: boolean;
  loadingMore: boolean;
  replayingId: string | null;
  bulkReplaying: boolean;
  preparingBulkReplay: boolean;
  autoRefreshEnabled: boolean;
  sseStatus: 'connected' | 'reconnecting' | 'closed';
  hasWorkInFlight: boolean;
  onToggleAutoRefresh: () => void;
  lastUpdatedAt: string | null;
  error: string | null;
  onRetry: () => void;
  onOpenRegisterEndpoint: () => void;
  onOpenSendEvent: () => void;
  deliveries: Delivery[];
  deliveriesCursor: string | null;
  blockedErrorDetails?: Record<string, string>;
  stats: StatsResponse | null;
  onSelectStatsState: (state: DeliveryState) => void;
  onLoadMoreDeliveries: () => void;
  onReplayDelivery: (deliveryId: string) => void;
  onRequestBulkReplayDead: () => void;
  deliveryStateFilter: DeliveryState | 'all';
  onChangeDeliveryStateFilter: (state: DeliveryState | 'all') => void;
  selectedEndpointFilter: string | null;
  onChangeEndpointFilter: (endpointId: string | null) => void;
  selectedEventFilter: string | null;
  onChangeEventFilter: (eventId: string | null) => void;
  onClearAllDeliveryFilters: () => void;
  events: EventListItem[];
  eventsCursor: string | null;
  onLoadMoreEvents: () => void;
  onViewEventDeliveries: (eventId: string) => void;
  endpoints: Endpoint[];
  endpointsCursor: string | null;
  onLoadMoreEndpoints: () => void;
  apiKeys: ApiKeyRecord[];
  activeApiKeyId: string;
  apiKeysLoading: boolean;
  onCreateApiKey: (name: string) => Promise<CreateApiKeyResponse>;
  onRevokeApiKey: (keyId: string) => Promise<void>;
  onLabEndpointCreated: (created: CreateEndpointResponse) => void;
  onNotify: (variant: ToastVariant, title: string, message?: string) => void;
  selectedTarget: InspectorTarget;
  onSelectTarget: (target: InspectorTarget) => void;
}

export function CenterStreamPanel({
  section,
  loading,
  refreshing,
  loadingMore,
  replayingId,
  bulkReplaying,
  preparingBulkReplay,
  autoRefreshEnabled,
  sseStatus,
  hasWorkInFlight,
  onToggleAutoRefresh,
  lastUpdatedAt,
  error,
  onRetry,
  onOpenRegisterEndpoint,
  onOpenSendEvent,
  deliveries,
  deliveriesCursor,
  blockedErrorDetails,
  stats,
  onSelectStatsState,
  onLoadMoreDeliveries,
  onReplayDelivery,
  onRequestBulkReplayDead,
  deliveryStateFilter,
  onChangeDeliveryStateFilter,
  selectedEndpointFilter,
  onChangeEndpointFilter,
  selectedEventFilter,
  onChangeEventFilter,
  onClearAllDeliveryFilters,
  events,
  eventsCursor,
  onLoadMoreEvents,
  onViewEventDeliveries,
  endpoints,
  endpointsCursor,
  onLoadMoreEndpoints,
  apiKeys,
  activeApiKeyId,
  apiKeysLoading,
  onCreateApiKey,
  onRevokeApiKey,
  onLabEndpointCreated,
  onNotify,
  selectedTarget,
  onSelectTarget,
}: CenterStreamPanelProps) {
  const sectionTitle =
    section === 'deliveries'
      ? 'Deliveries'
      : section === 'dead-letters'
        ? 'Dead Letters'
        : section === 'events'
          ? 'Events'
          : section === 'endpoints'
            ? 'Registered Endpoints'
            : section === 'api-keys'
              ? 'API Keys'
              : section === 'lab'
                ? 'Chaos Receiver Lab'
                : section === 'verify'
                  ? 'Verify Playground'
                  : 'SSRF Attack Lab';

  return (
    <main id="main-content" tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--hr-bg)] focus:outline-none">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hr-border)] bg-[var(--hr-panel)] px-4 py-3 sm:px-5 sm:py-3.5">
        <div className="min-w-0">
          <h1 className="text-base font-semibold tracking-tight text-[var(--hr-text)]">
            {sectionTitle}
          </h1>
          <p className="text-xs text-[var(--hr-text-subtle)]">
            {section === 'deliveries' &&
              'Filter by state, endpoint, or event; inspect attempts or replay dead-lettered deliveries.'}
            {section === 'dead-letters' &&
              'Exhausted deliveries (state=dead). Replay individual rows or all dead deliveries for the selected endpoint.'}
            {section === 'events' &&
              'Ingested JSON events ordered newest first with delivery state counts.'}
            {section === 'endpoints' &&
              'Webhook destinations, circuit breaker states, and secret rotation controls.'}
            {section === 'api-keys' &&
              'Issue, inspect, and revoke tenant bearer keys. Plaintext keys are displayed once at creation.'}
            {section === 'lab' &&
              'Configure named test receivers (/r/{name}), test signing secrets, and watch incoming webhook requests live.'}
            {section === 'verify' &&
              'Verify Standard Webhooks signatures locally in your browser using Web Crypto HMAC-SHA256.'}
            {section === 'attack-lab' &&
              'Dry-run SSRF checks against private IPs, alternate IPv4 notations, IPv6 forms, and disallowed ports.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {lastUpdatedAt && (
            <span className="hidden font-mono text-[11px] text-[var(--hr-text-subtle)] sm:inline">
              Updated{' '}
              <time dateTime={lastUpdatedAt}>
                {new Date(lastUpdatedAt).toLocaleTimeString()}
              </time>
            </span>
          )}

          {section === 'events' && (
            <button
              type="button"
              onClick={onOpenSendEvent}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-slate-950"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              Send Event
            </button>
          )}

          {section === 'endpoints' && (
            <button
              type="button"
              onClick={onOpenRegisterEndpoint}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-slate-950"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Register Endpoint
            </button>
          )}

          <button
            type="button"
            role="switch"
            aria-checked={autoRefreshEnabled}
            aria-label="Toggle live stream updates and polling fallback"
            title={
              autoRefreshEnabled
                ? sseStatus === 'connected'
                  ? 'Live fetch stream connected'
                  : 'Live stream reconnecting with polling fallback'
                : 'Live updates paused'
            }
            onClick={onToggleAutoRefresh}
            className={
              autoRefreshEnabled
                ? sseStatus === 'connected'
                  ? 'inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300'
                  : 'inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-300'
                : 'inline-flex items-center gap-1.5 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1.5 text-xs font-medium text-[var(--hr-text-muted)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)]'
            }
          >
            <span
              className={
                !autoRefreshEnabled
                  ? 'h-2 w-2 rounded-full bg-slate-400'
                  : sseStatus !== 'connected'
                    ? 'h-2 w-2 animate-pulse rounded-full bg-amber-500'
                    : hasWorkInFlight
                      ? 'h-2 w-2 animate-pulse rounded-full bg-emerald-500'
                      : 'h-2 w-2 rounded-full bg-emerald-500/80'
              }
            />
            {autoRefreshEnabled
              ? sseStatus === 'connected'
                ? 'Live'
                : hasWorkInFlight
                  ? 'Polling 2s'
                  : 'Reconnecting'
              : 'Paused'}
          </button>

          <button
            type="button"
            onClick={onRetry}
            disabled={loading || refreshing}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-medium text-[var(--hr-text)] transition-colors hover:bg-[var(--hr-panel-muted)] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading || refreshing ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>
      </header>

      <StatsBar
        stats={stats}
        loading={loading}
        onSelectState={onSelectStatsState}
      />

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
        {(section === 'deliveries' || section === 'dead-letters') && (
          <DeliveriesTableView
            deliveries={deliveries}
            endpoints={endpoints}
            events={events}
            stats={stats}
            blockedErrorDetails={blockedErrorDetails}
            nextCursor={deliveriesCursor}
            loading={loading}
            loadingMore={loadingMore}
            replayingId={replayingId}
            bulkReplaying={bulkReplaying}
            preparingBulkReplay={preparingBulkReplay}
            deadLettersMode={section === 'dead-letters'}
            stateFilter={section === 'dead-letters' ? 'dead' : deliveryStateFilter}
            endpointFilter={selectedEndpointFilter}
            eventFilter={selectedEventFilter}
            selectedDeliveryId={
              selectedTarget?.kind === 'delivery' ? selectedTarget.item.id : null
            }
            onChangeStateFilter={onChangeDeliveryStateFilter}
            onChangeEndpointFilter={onChangeEndpointFilter}
            onChangeEventFilter={onChangeEventFilter}
            onClearAllFilters={onClearAllDeliveryFilters}
            onSelectDelivery={(delivery) =>
              onSelectTarget({ kind: 'delivery', item: delivery })
            }
            onReplayDelivery={onReplayDelivery}
            onRequestBulkReplayDead={onRequestBulkReplayDead}
            onOpenSendEvent={onOpenSendEvent}
            onLoadMore={onLoadMoreDeliveries}
          />
        )}

        {section === 'events' && (
          <EventsListView
            events={events}
            nextCursor={eventsCursor}
            loading={loading}
            loadingMore={loadingMore}
            selectedEventId={
              selectedTarget?.kind === 'event' ? selectedTarget.item.id : null
            }
            onSelectEvent={(event) => onSelectTarget({ kind: 'event', item: event })}
            onViewEventDeliveries={onViewEventDeliveries}
            onOpenSendEvent={onOpenSendEvent}
            onLoadMore={onLoadMoreEvents}
          />
        )}

        {section === 'endpoints' && (
          <>
            {loading && endpoints.length === 0 ? (
              <div className="space-y-2.5 p-4" aria-label="Loading endpoints">
                {[1, 2, 3, 4].map((row) => (
                  <div
                    key={row}
                    className="h-18 animate-pulse rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)]"
                  />
                ))}
              </div>
            ) : endpoints.length === 0 ? (
              <div className="flex h-full min-h-56 flex-col items-center justify-center px-6 py-12 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--hr-border)] bg-[var(--hr-panel)] text-[var(--hr-text-subtle)]">
                  <Inbox className="h-5 w-5" aria-hidden="true" />
                </div>
                <h2 className="mt-3 text-sm font-semibold text-[var(--hr-text)]">
                  No endpoints found
                </h2>
                <p className="mt-1 max-w-sm text-xs text-[var(--hr-text-subtle)]">
                  Register your first HTTP/HTTPS webhook endpoint to start receiving
                  events.
                </p>
                <button
                  type="button"
                  onClick={onOpenRegisterEndpoint}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-slate-950"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Register Endpoint
                </button>
              </div>
            ) : (
              <div className="space-y-2 p-4">
                {endpoints.map((endpoint) => {
                  const isSelected =
                    selectedTarget?.kind === 'endpoint' &&
                    selectedTarget.item.id === endpoint.id;
                  return (
                    <button
                      key={endpoint.id}
                      type="button"
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() =>
                        onSelectTarget({ kind: 'endpoint', item: endpoint })
                      }
                      className={
                        isSelected
                          ? 'flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--hr-accent)] bg-[var(--hr-panel)] p-3.5 text-left shadow-xs'
                          : 'flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-3.5 text-left transition-colors hover:border-[var(--hr-border-strong)]'
                      }
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <EndpointStatusBadge status={endpoint.status} />
                            <CircuitStateBadge
                              state={endpoint.circuit.state}
                              openUntil={endpoint.circuit.open_until}
                            />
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

                {endpointsCursor && (
                  <div className="pt-2 text-center">
                    <button
                      type="button"
                      onClick={onLoadMoreEndpoints}
                      disabled={loadingMore}
                      className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-4 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)] disabled:opacity-50"
                    >
                      {loadingMore ? 'Loading more…' : 'Load more'}
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {section === 'api-keys' && (
          <div className="p-4">
            <ApiKeysPanel
              keys={apiKeys}
              activeKeyId={activeApiKeyId}
              loading={apiKeysLoading}
              onCreateKey={onCreateApiKey}
              onRevokeKey={onRevokeApiKey}
              onNotify={onNotify}
            />
          </div>
        )}

        {section === 'lab' && (
          <LabPanel
            endpoints={endpoints}
            onEndpointCreated={onLabEndpointCreated}
            onOpenSendEvent={onOpenSendEvent}
            onNotify={onNotify}
          />
        )}

        {section === 'verify' && <VerifyPlaygroundPanel />}

        {section === 'attack-lab' && (
          <AttackLabPanel onEndpointCreated={onLabEndpointCreated} />
        )}
      </div>
    </main>
  );
}
