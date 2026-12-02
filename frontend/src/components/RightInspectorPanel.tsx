import { useEffect, useState } from 'react';
import { Clock, Info, Layers, Terminal } from 'lucide-react';
import { apiClient } from '../api/client';
import {
  ERROR_CLASS_EXPLANATIONS,
  type Attempt,
  type CreateEndpointResponse,
  type CreateEventResponse,
  type Delivery,
} from '../api/types';
import type { InspectorTarget } from './CenterStreamPanel';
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
  oneTimeSecret: EphemeralSecret | null;
  onInspectDelivery: (delivery: Delivery) => void;
  onEndpointCreated: (response: CreateEndpointResponse) => void;
  onEventSent: (response: CreateEventResponse) => void;
  onCancelComposer: () => void;
  onDismissSecret: () => void;
}

function formatIso(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString();
}

export function RightInspectorPanel({
  target,
  oneTimeSecret,
  onInspectDelivery,
  onEndpointCreated,
  onEventSent,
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

  const deliveryId = target?.kind === 'delivery' ? target.item.id : null;
  const eventId = target?.kind === 'event' ? target.item.id : null;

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
  }, [deliveryId]);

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

  const attemptsLoading = Boolean(deliveryId && attemptsState.deliveryId !== deliveryId);
  const attempts = deliveryId && attemptsState.deliveryId === deliveryId ? attemptsState.data : [];
  const attemptsError =
    deliveryId && attemptsState.deliveryId === deliveryId ? attemptsState.error : null;

  const eventDeliveriesLoading = Boolean(
    eventId && eventDeliveriesState.eventId !== eventId,
  );
  const eventDeliveries =
    eventId && eventDeliveriesState.eventId === eventId ? eventDeliveriesState.data : [];

  return (
    <aside
      aria-label="Detail inspector"
      className="flex w-full shrink-0 flex-col border-t border-[var(--hr-border)] bg-[var(--hr-panel)] lg:h-full lg:w-96 lg:border-t-0 lg:border-l xl:w-[28rem]"
    >
      <div className="flex items-center justify-between border-b border-[var(--hr-border)] px-5 py-3.5">
        <span className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
          Inspector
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

      {!target ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
          <Layers className="h-7 w-7 text-[var(--hr-text-subtle)]" aria-hidden="true" />
          <p className="mt-2.5 text-sm font-medium text-[var(--hr-text)]">
            Select a record to inspect
          </p>
          <p className="mt-1 max-w-xs text-xs text-[var(--hr-text-subtle)]">
            Choose any delivery, event, or endpoint from the stream to inspect payloads,
            plain-language failure reasons, and HTTP attempt snippets.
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
              onInspectDelivery={onInspectDelivery}
              onCancel={onCancelComposer}
            />
          )}
          {target.kind === 'delivery' && (
            <>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <DeliveryStateBadge state={target.item.state} />
                  <ErrorClassBadge errorClass={target.item.last_error_class} />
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
                  <Info className="h-3.5 w-3.5 text-[var(--hr-accent-text)]" aria-hidden="true" />
                  Diagnosis
                </div>
                <p className="mt-1 text-xs leading-relaxed text-[var(--hr-text-muted)]">
                  {ERROR_CLASS_EXPLANATIONS[target.item.last_error_class]}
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
                    {target.item.last_duration_ms} ms
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--hr-text-subtle)]">Attempts</dt>
                  <dd className="mt-0.5 font-mono font-medium text-[var(--hr-text)]">
                    {target.item.attempt_count}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--hr-text-subtle)]">Event ID</dt>
                  <dd className="mt-0.5 truncate font-mono font-medium text-[var(--hr-text)]">
                    {target.item.event_id.slice(0, 13)}…
                  </dd>
                </div>
              </dl>

              <div>
                <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
                  <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                  Attempt History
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
                  <div className="mt-2 space-y-2.5">
                    {attempts.map((attempt) => (
                      <div
                        key={attempt.id}
                        className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-mono font-semibold text-[var(--hr-text)]">
                            Attempt #{attempt.attempt_no}
                          </span>
                          <div className="flex items-center gap-2">
                            <ErrorClassBadge errorClass={attempt.error_class} />
                            <span className="font-mono text-[var(--hr-text-subtle)]">
                              {attempt.duration_ms}ms
                            </span>
                          </div>
                        </div>
                        <p className="mt-1 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                          Started: {formatIso(attempt.started_at)} · Status:{' '}
                          {attempt.http_status ?? 'none'}
                        </p>
                        {attempt.response_snippet !== null && (
                          <div className="mt-2.5">
                            <div className="flex items-center gap-1 text-[11px] font-medium text-[var(--hr-text-subtle)]">
                              <Terminal className="h-3 w-3" aria-hidden="true" />
                              Response snippet (2 KB cap)
                            </div>
                            <pre className="mt-1 max-h-40 overflow-auto rounded border border-[var(--hr-border)] bg-[var(--hr-code-bg)] p-2.5 font-mono text-[11px] whitespace-pre-wrap break-all text-[var(--hr-text)]">
                              {attempt.response_snippet}
                            </pre>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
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
                <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
                  Fan-Out Deliveries ({target.item.delivery_counts.succeeded} ok ·{' '}
                  {target.item.delivery_counts.failed} failed)
                </h2>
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
                            {del.last_duration_ms}ms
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
                <EndpointStatusBadge status={target.item.status} />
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
                  <dt className="text-[var(--hr-text-subtle)]">Subscribed Event Types</dt>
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
            </>
          )}
        </div>
      )}
    </aside>
  );
}
