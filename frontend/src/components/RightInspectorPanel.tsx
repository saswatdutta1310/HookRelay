import { useEffect, useRef, useState } from 'react';
import { Clock, Info, Layers, Loader2, RotateCcw, Terminal, X } from 'lucide-react';
import { apiClient } from '../api/client';
import {
  ERROR_CLASS_EXPLANATIONS,
  type Attempt,
  type CreateEndpointResponse,
  type CreateEventResult,
  type Delivery,
  type Endpoint,
  type EventListItem,
} from '../api/types';
import { formatIso } from '../utils/format';
import type { InspectorTarget } from './CenterStreamPanel';
import { DeliveryTimelineWaterfall } from './DeliveryTimelineWaterfall';
import { CircuitStateBadge, EndpointDetailSection } from './EndpointDetailSection';
import { OneTimeSecretCard } from './OneTimeSecretCard';
import { RegisterEndpointForm } from './RegisterEndpointForm';
import { SendEventForm } from './SendEventForm';
import {
  DeliveryStateBadge,
  EndpointStatusBadge,
  ErrorClassBadge,
} from './StatusBadge';

export interface EphemeralSecret {
  endpointId: string;
  endpointUrl: string;
  secret: string;
}

interface RightInspectorPanelProps {
  target: InspectorTarget;
  events: EventListItem[];
  endpoints?: Endpoint[];
  liveAttemptTick?: number;
  oneTimeSecret: EphemeralSecret | null;
  replayingId: string | null;
  onCloseDrawer: () => void;
  onInspectDelivery: (delivery: Delivery) => void;
  onReplayDelivery: (deliveryId: string) => void;
  onFilterDeliveriesByEvent: (eventId: string) => void;
  onEndpointCreated: (response: CreateEndpointResponse) => void;
  onEndpointUpdated?: (updated: Endpoint) => void;
  onNotify?: (
    variant: 'success' | 'info' | 'warning' | 'error',
    title: string,
    message?: string,
  ) => void;
  onEventSent: (result: CreateEventResult) => void;
  onEventDeliveriesUpdated?: (eventId: string, deliveries: Delivery[]) => void;
  onCancelComposer: () => void;
  onDismissSecret: () => void;
}

export function RightInspectorPanel({
  target,
  events,
  endpoints = [],
  liveAttemptTick = 0,
  oneTimeSecret,
  replayingId,
  onCloseDrawer,
  onInspectDelivery,
  onReplayDelivery,
  onFilterDeliveriesByEvent,
  onEndpointCreated,
  onEndpointUpdated,
  onNotify,
  onEventSent,
  onEventDeliveriesUpdated,
  onCancelComposer,
  onDismissSecret,
}: RightInspectorPanelProps) {
  const [attemptsState, setAttemptsState] = useState<{
    deliveryId: string | null;
    data: Attempt[];
    error: string | null;
  }>({ deliveryId: null, data: [], error: null });

  const [eventDeliveriesState, setEventDeliveriesState] = useState<{
    eventId: string | null;
    data: Delivery[];
  }>({ eventId: null, data: [] });

  const [selectedAttemptId, setSelectedAttemptId] = useState<string | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const hadTargetRef = useRef<boolean>(false);

  const deliveryId = target?.kind === 'delivery' ? target.item.id : null;
  const deliveryAttemptCount = target?.kind === 'delivery' ? target.item.attempt_count : null;
  const deliveryState = target?.kind === 'delivery' ? target.item.state : null;
  const eventId = target?.kind === 'event' ? target.item.id : null;

  const handleSelectWaterfallAttempt = (attemptId: string) => {
    setSelectedAttemptId(attemptId);
    const element = document.getElementById(`attempt-detail-${attemptId}`);
    element?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  useEffect(() => {
    if (!deliveryId) return;
    let cancelled = false;

    apiClient
      .listDeliveryAttempts(deliveryId)
      .then((res) => {
        if (!cancelled) {
          setAttemptsState({ deliveryId, data: res.data, error: null });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setAttemptsState({
            deliveryId,
            data: [],
            error: err instanceof Error ? err.message : 'Failed to load attempts.',
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [deliveryId, deliveryAttemptCount, deliveryState, liveAttemptTick]);

  useEffect(() => {
    if (!eventId) return;
    let cancelled = false;

    apiClient
      .listDeliveries({ event_id: eventId, limit: 50 })
      .then((res) => {
        if (!cancelled) {
          setEventDeliveriesState({ eventId, data: res.data });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setEventDeliveriesState({ eventId, data: [] });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [eventId]);

  useEffect(() => {
    const hasTarget = target !== null;
    if (hasTarget && !hadTargetRef.current) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (
        typeof window !== 'undefined' &&
        window.innerWidth < 1024 &&
        target.kind !== 'register-endpoint' &&
        target.kind !== 'send-event'
      ) {
        closeButtonRef.current?.focus();
      }
    } else if (!hasTarget && hadTargetRef.current) {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev?.isConnected) {
        prev.focus();
      }
    }
    hadTargetRef.current = hasTarget;
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      onCloseDrawer();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onCloseDrawer, target]);

  const attemptsLoading = Boolean(deliveryId && attemptsState.deliveryId !== deliveryId);
  const attempts =
    deliveryId && attemptsState.deliveryId === deliveryId ? attemptsState.data : [];
  const attemptsError =
    deliveryId && attemptsState.deliveryId === deliveryId ? attemptsState.error : null;

  const eventDeliveriesLoading = Boolean(
    eventId && eventDeliveriesState.eventId !== eventId,
  );
  const eventDeliveries =
    eventId && eventDeliveriesState.eventId === eventId ? eventDeliveriesState.data : [];

  const linkedDeliveryEvent =
    target?.kind === 'delivery'
      ? events.find((ev) => ev.id === target.item.event_id)
      : undefined;
  const linkedDeliveryEndpoint =
    target?.kind === 'delivery'
      ? endpoints.find((ep) => ep.id === target.item.endpoint_id)
      : undefined;

  const drawerTitle =
    target?.kind === 'delivery'
      ? 'Delivery Detail'
      : target?.kind === 'event'
        ? 'Event Detail'
        : target?.kind === 'endpoint'
          ? 'Endpoint Detail'
          : target?.kind === 'register-endpoint'
            ? 'Register Endpoint'
            : target?.kind === 'send-event'
              ? 'Send Event'
              : 'Detail Drawer';

  return (
    <>
      {target && (
        <div
          aria-hidden="true"
          onClick={onCloseDrawer}
          className="fixed inset-0 z-30 bg-slate-950/50 backdrop-blur-[1px] lg:hidden"
        />
      )}

      <aside
        aria-label={drawerTitle}
        className={
          target
            ? 'fixed inset-y-0 right-0 z-40 flex w-full max-w-md flex-col border-l border-[var(--hr-border)] bg-[var(--hr-panel)] shadow-2xl lg:static lg:z-auto lg:h-full lg:w-96 lg:max-w-none lg:shrink-0 lg:shadow-none xl:w-[28rem]'
            : 'hidden shrink-0 border-l border-[var(--hr-border)] bg-[var(--hr-panel)] lg:flex lg:h-full lg:w-96 lg:flex-col xl:w-[28rem]'
        }
      >
        <div className="flex items-center justify-between border-b border-[var(--hr-border)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
              {drawerTitle}
            </span>
            {target && (
              <span className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-[11px] text-[var(--hr-text-muted)]">
                {target.kind === 'register-endpoint'
                  ? 'new endpoint'
                  : target.kind === 'send-event'
                    ? 'send event'
                    : target.kind}
              </span>
            )}
          </div>

          {target && (
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onCloseDrawer}
              aria-label="Close detail drawer"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-transparent text-[var(--hr-text-subtle)] transition-colors hover:border-[var(--hr-border)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>

        {!target ? (
          <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
            <Layers className="h-7 w-7 text-[var(--hr-text-subtle)]" aria-hidden="true" />
            <p className="mt-2.5 text-sm font-medium text-[var(--hr-text)]">
              Select a record to inspect
            </p>
            <p className="mt-1 max-w-xs text-xs text-[var(--hr-text-subtle)]">
              Choose any delivery, event, or endpoint from the stream to open its
              detail drawer and inspect attempt diagnostics.
            </p>
          </div>
        ) : (
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
            {target.kind === 'register-endpoint' && (
              <RegisterEndpointForm
                onCreated={onEndpointCreated}
                onCancel={onCancelComposer}
              />
            )}

            {target.kind === 'send-event' && (
              <SendEventForm
                onEventSent={onEventSent}
                onDeliveriesUpdated={onEventDeliveriesUpdated}
                onInspectDelivery={onInspectDelivery}
                onCancel={onCancelComposer}
              />
            )}

            {target.kind === 'delivery' && (
              <>
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <DeliveryStateBadge state={target.item.state} />
                      <ErrorClassBadge errorClass={target.item.last_error_class} />
                    </div>
                    {target.item.state === 'dead' && (
                      <button
                        type="button"
                        onClick={() => onReplayDelivery(target.item.id)}
                        disabled={replayingId === target.item.id}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-slate-950"
                      >
                        {replayingId === target.item.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        Replay Delivery
                      </button>
                    )}
                  </div>
                  <p className="mt-2 break-all font-mono text-xs font-medium text-[var(--hr-text)]">
                    {target.item.endpoint_url}
                  </p>
                  <p className="mt-1 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                    Delivery ID: {target.item.id}
                  </p>
                </div>

                <div className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--hr-text)]">
                    <Info
                      className="h-3.5 w-3.5 text-[var(--hr-accent-text)]"
                      aria-hidden="true"
                    />
                    Latest Diagnosis
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--hr-text-muted)]">
                    {target.item.last_error_class
                      ? ERROR_CLASS_EXPLANATIONS[target.item.last_error_class]
                      : 'Queued for asynchronous worker delivery.'}
                  </p>
                </div>

                <dl className="grid grid-cols-2 gap-3 rounded-lg border border-[var(--hr-border)] p-3.5 text-xs">
                  <div>
                    <dt className="text-[var(--hr-text-subtle)]">HTTP Status</dt>
                    <dd className="mt-0.5 font-mono font-medium text-[var(--hr-text)]">
                      {target.item.last_http_status ?? 'No response'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--hr-text-subtle)]">Duration</dt>
                    <dd className="mt-0.5 font-mono font-medium text-[var(--hr-text)]">
                      {target.item.last_duration_ms !== null
                        ? `${target.item.last_duration_ms} ms`
                        : '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--hr-text-subtle)]">Attempts</dt>
                    <dd className="mt-0.5 font-mono font-medium tabular-nums text-[var(--hr-text)]">
                      {target.item.attempt_count} / {target.item.max_attempts}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--hr-text-subtle)]">Event</dt>
                    <dd className="mt-0.5 truncate font-mono font-medium text-[var(--hr-text)]">
                      <button
                        type="button"
                        onClick={() => onFilterDeliveriesByEvent(target.item.event_id)}
                        className="text-left text-[var(--hr-accent-text)] hover:underline"
                        title={`Filter deliveries by event ${target.item.event_id}`}
                      >
                        {linkedDeliveryEvent
                          ? linkedDeliveryEvent.type
                          : `${target.item.event_id.slice(0, 13)}…`}
                      </button>
                    </dd>
                  </div>
                  {target.item.state === 'blocked' && (
                    <div className="col-span-2">
                      <dt className="text-[var(--hr-text-subtle)]">Retry Policy</dt>
                      <dd className="mt-0.5 font-mono text-[11px] font-medium text-fuchsia-700 dark:text-fuchsia-300">
                        Not retried (terminal SSRF block)
                      </dd>
                    </div>
                  )}
                  {(target.item.state === 'pending' || target.item.state === 'retrying') &&
                    linkedDeliveryEndpoint?.circuit.state === 'open' && (
                      <div className="col-span-2">
                        <dt className="text-[var(--hr-text-subtle)]">Circuit Hold</dt>
                        <dd className="mt-0.5 font-mono text-[11px] font-medium text-amber-700 dark:text-amber-300">
                          {linkedDeliveryEndpoint.circuit.open_until
                            ? `held: circuit open until ${formatIso(linkedDeliveryEndpoint.circuit.open_until)}`
                            : 'held: circuit open'}
                        </dd>
                      </div>
                    )}
                  {target.item.next_attempt_at && (
                    <div className="col-span-2">
                      <dt className="text-[var(--hr-text-subtle)]">Next Attempt At</dt>
                      <dd className="mt-0.5 font-mono text-[11px] font-medium text-[var(--hr-text)]">
                        {formatIso(target.item.next_attempt_at)}
                      </dd>
                    </div>
                  )}
                </dl>

                <DeliveryTimelineWaterfall
                  delivery={target.item}
                  attempts={attempts}
                  endpoint={linkedDeliveryEndpoint}
                  loading={attemptsLoading}
                  replayingId={replayingId}
                  selectedAttemptId={selectedAttemptId}
                  onSelectAttempt={handleSelectWaterfallAttempt}
                  onReplayDelivery={onReplayDelivery}
                />

                <div>
                  <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
                    <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                    Attempts ({attemptsLoading ? '…' : attempts.length})
                  </h2>

                  {attemptsLoading ? (
                    <div className="mt-2 h-24 animate-pulse rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)]" />
                  ) : attemptsError ? (
                    <p className="mt-2 text-xs text-rose-600 dark:text-rose-300">
                      {attemptsError}
                    </p>
                  ) : attempts.length === 0 ? (
                    <p className="mt-2 text-xs text-[var(--hr-text-subtle)]">
                      No attempts recorded yet.
                    </p>
                  ) : (
                    <ol className="mt-2 space-y-3">
                      {attempts.map((attempt) => (
                        <li
                          key={attempt.id}
                          id={`attempt-detail-${attempt.id}`}
                          className={
                            selectedAttemptId === attempt.id
                              ? 'rounded-lg border border-[var(--hr-accent)] bg-[var(--hr-panel-muted)] p-3.5 transition-colors'
                              : 'rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3.5 transition-colors'
                          }
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-mono font-semibold text-[var(--hr-text)]">
                              Attempt #{attempt.attempt_no}
                            </span>
                            <div className="flex items-center gap-2">
                              <span className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--hr-text)]">
                                {attempt.http_status !== null
                                  ? `HTTP ${attempt.http_status}`
                                  : 'No HTTP response'}
                              </span>
                              <span className="font-mono text-[var(--hr-text-subtle)]">
                                {attempt.duration_ms} ms
                              </span>
                            </div>
                          </div>

                          <div className="mt-2 flex flex-wrap items-start gap-2 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] p-2.5 text-xs">
                            <ErrorClassBadge errorClass={attempt.error_class} />
                            <div className="min-w-0 flex-1 space-y-1">
                              <p className="leading-snug text-[var(--hr-text-muted)]">
                                {ERROR_CLASS_EXPLANATIONS[attempt.error_class]}
                              </p>
                              {attempt.error_detail && (
                                <p className="break-words font-mono text-[11px] text-fuchsia-700 dark:text-fuchsia-300">
                                  {attempt.error_detail}
                                </p>
                              )}
                            </div>
                          </div>

                          <p className="mt-2 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                            Started:{' '}
                            <time dateTime={attempt.started_at}>
                              {formatIso(attempt.started_at)}
                            </time>
                          </p>

                          {attempt.next_retry_at && (
                            <p className="mt-0.5 font-mono text-[11px] text-amber-700 dark:text-amber-300">
                              Next retry:{' '}
                              <time dateTime={attempt.next_retry_at}>
                                {formatIso(attempt.next_retry_at)}
                              </time>
                            </p>
                          )}

                          <div className="mt-2.5">
                            <div className="flex items-center gap-1 text-[11px] font-medium text-[var(--hr-text-subtle)]">
                              <Terminal className="h-3 w-3" aria-hidden="true" />
                              Response snippet
                            </div>
                            {attempt.response_snippet !== null ? (
                              <pre className="mt-1 max-h-44 overflow-auto rounded border border-[var(--hr-border)] bg-[var(--hr-code-bg)] p-2.5 font-mono text-[11px] whitespace-pre-wrap break-all text-[var(--hr-text)]">
                                {attempt.response_snippet}
                              </pre>
                            ) : (
                              <pre className="mt-1 rounded border border-dashed border-[var(--hr-border)] bg-[var(--hr-code-bg)]/60 p-2.5 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                                No response body captured.
                              </pre>
                            )}
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              </>
            )}

            {target.kind === 'event' && (
              <>
                <div>
                  <span className="rounded bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-xs font-semibold text-[var(--hr-text)]">
                    {target.item.type}
                  </span>
                  <p className="mt-2 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                    Event ID: {target.item.id}
                  </p>
                  <p className="mt-0.5 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                    Created: {formatIso(target.item.created_at)}
                  </p>
                </div>

                <div>
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
                    Payload Data
                  </h2>
                  <pre className="mt-2 max-h-60 overflow-auto rounded-lg border border-[var(--hr-border)] bg-[var(--hr-code-bg)] p-3 font-mono text-[11px] text-[var(--hr-text)]">
                    {JSON.stringify(target.item.data, null, 2)}
                  </pre>
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
                      Fan-Out ({target.item.delivery_counts.succeeded} ok ·{' '}
                      {target.item.delivery_counts.pending +
                        target.item.delivery_counts.delivering +
                        target.item.delivery_counts.retrying}{' '}
                      active · {target.item.delivery_counts.dead} dead)
                    </h2>
                    <button
                      type="button"
                      onClick={() => onFilterDeliveriesByEvent(target.item.id)}
                      className="text-[11px] font-medium text-[var(--hr-accent-text)] hover:underline"
                    >
                      Open in table
                    </button>
                  </div>
                  {eventDeliveriesLoading ? (
                    <div className="mt-2 h-16 animate-pulse rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)]" />
                  ) : eventDeliveries.length === 0 ? (
                    <p className="mt-2 text-xs text-[var(--hr-text-subtle)]">
                      No matching active endpoints received this event.
                    </p>
                  ) : (
                    <div className="mt-2 space-y-2">
                      {eventDeliveries.map((del) => (
                        <button
                          key={del.id}
                          type="button"
                          onClick={() => onInspectDelivery(del)}
                          className="w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-2.5 text-left transition-colors hover:border-[var(--hr-accent)]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <DeliveryStateBadge state={del.state} />
                            <span className="font-mono text-[11px] text-[var(--hr-text-subtle)]">
                              {del.last_duration_ms !== null
                                ? `${del.last_duration_ms} ms`
                                : 'queued'}
                            </span>
                          </div>
                          <p className="mt-1 truncate font-mono text-[11px] text-[var(--hr-text)]">
                            {del.endpoint_url}
                          </p>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}

            {target.kind === 'endpoint' && (
              <>
                {oneTimeSecret && oneTimeSecret.endpointId === target.item.id && (
                  <OneTimeSecretCard
                    secret={oneTimeSecret.secret}
                    endpointUrl={oneTimeSecret.endpointUrl}
                    onDismiss={onDismissSecret}
                  />
                )}

                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <EndpointStatusBadge status={target.item.status} />
                    <CircuitStateBadge
                      state={target.item.circuit.state}
                      openUntil={target.item.circuit.open_until}
                    />
                  </div>
                  <p className="mt-1.5 text-xs text-[var(--hr-text-subtle)]">
                    {target.item.status === 'active' &&
                      'Active — circuit closed; delivering events normally.'}
                    {target.item.status === 'degraded' &&
                      'Degraded — circuit half-open; testing recovery with a single probe.'}
                    {target.item.status === 'paused' &&
                      'Paused — circuit open; deliveries held without consuming attempts.'}
                    {target.item.status === 'disabled' &&
                      'Disabled — endpoint is administratively disabled.'}
                  </p>
                  <p className="mt-2 break-all font-mono text-xs font-medium text-[var(--hr-text)]">
                    {target.item.url}
                  </p>
                  <p className="mt-1 text-xs text-[var(--hr-text-muted)]">
                    {target.item.description || 'No description provided.'}
                  </p>
                </div>

                <dl className="grid grid-cols-2 gap-3 rounded-lg border border-[var(--hr-border)] p-3.5 text-xs">
                  <div>
                    <dt className="text-[var(--hr-text-subtle)]">Timeout</dt>
                    <dd className="mt-0.5 font-mono font-medium text-[var(--hr-text)]">
                      {target.item.timeout_ms} ms
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--hr-text-subtle)]">Endpoint ID</dt>
                    <dd className="mt-0.5 truncate font-mono font-medium text-[var(--hr-text)]">
                      {target.item.id.slice(0, 13)}…
                    </dd>
                  </div>
                  <div className="col-span-2">
                    <dt className="text-[var(--hr-text-subtle)]">
                      Subscribed Event Types
                    </dt>
                    <dd className="mt-1 flex flex-wrap gap-1.5">
                      {target.item.event_types.length === 0 ? (
                        <span className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-[11px] text-[var(--hr-text-muted)]">
                          * (all events)
                        </span>
                      ) : (
                        target.item.event_types.map((evType) => (
                          <span
                            key={evType}
                            className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-[11px] text-[var(--hr-text)]"
                          >
                            {evType}
                          </span>
                        ))
                      )}
                    </dd>
                  </div>
                  <div className="col-span-2">
                    <dt className="text-[var(--hr-text-subtle)]">Created At</dt>
                    <dd className="mt-0.5 font-mono text-[11px] text-[var(--hr-text-muted)]">
                      {formatIso(target.item.created_at)}
                    </dd>
                  </div>
                </dl>

                <EndpointDetailSection
                  key={target.item.id}
                  endpoint={target.item}
                  onEndpointUpdated={(updated) => onEndpointUpdated?.(updated)}
                  onNotify={(v, t, m) => onNotify?.(v, t, m)}
                />
              </>
            )}
          </div>
        )}
      </aside>
    </>
  );
}
