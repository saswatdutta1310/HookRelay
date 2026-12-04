import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Braces,
  CheckCircle2,
  ChevronRight,
  CopyPlus,
  KeyRound,
  Loader2,
  Repeat,
  Send,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import {
  ApiHttpError,
  ERROR_CLASS_EXPLANATIONS,
  type CreateEventResult,
  type Delivery,
  type DeliveryState,
} from '../api/types';
import {
  MAX_EVENT_DATA_BYTES,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  parseEventJsonText,
  validateEventTypeValue,
  validateIdempotencyKeyValue,
} from '../api/validation';
import { formatTimestamp } from '../utils/format';
import { DeliveryStateBadge, ErrorClassBadge } from './StatusBadge';

const EVENT_TYPE_SUGGESTIONS = [
  'order.created',
  'user.signed_up',
  'invoice.paid',
] as const;

const SAMPLE_PAYLOADS: Record<
  (typeof EVENT_TYPE_SUGGESTIONS)[number],
  Record<string, unknown>
> = {
  'order.created': {
    order_id: 'ord_9104',
    customer_id: 'cus_381',
    amount_cents: 14900,
    currency: 'USD',
  },
  'user.signed_up': {
    user_id: 'usr_502',
    email: 'dev@example.com',
    plan: 'starter',
  },
  'invoice.paid': {
    invoice_id: 'inv_4418',
    amount_paid_cents: 4900,
    currency: 'USD',
    paid_at: '2026-12-02T12:00:00Z',
  },
};

const LIVE_POLL_INTERVAL_MS = 1500;

function isActiveDeliveryState(state: DeliveryState): boolean {
  return state === 'pending' || state === 'delivering' || state === 'retrying';
}

function generateIdempotencyKey(): string {
  return `idem_${crypto.randomUUID().slice(0, 12)}`;
}

function mergeDeliveriesById(existing: Delivery[], latest: Delivery[]): Delivery[] {
  const byId = new Map(latest.map((item) => [item.id, item]));
  const updated = existing.map((item) => byId.get(item.id) ?? item);
  const existingIds = new Set(existing.map((item) => item.id));
  for (const item of latest) {
    if (!existingIds.has(item.id)) {
      updated.push(item);
    }
  }
  return updated;
}

function describeDeliveryStatus(delivery: Delivery): string {
  if (delivery.last_error_class) {
    const base = ERROR_CLASS_EXPLANATIONS[delivery.last_error_class];
    if (delivery.state === 'retrying' && delivery.next_attempt_at) {
      return `${base} Retrying at ${formatTimestamp(delivery.next_attempt_at)}.`;
    }
    return base;
  }
  if (delivery.state === 'delivering') {
    return 'Delivering to webhook endpoint…';
  }
  return 'Queued as pending for background worker delivery.';
}

interface IdempotencyConflictState {
  key: string;
  serverMessage: string;
}

interface SendTwiceSummary {
  key: string;
  firstStatus: 200 | 202;
  secondStatus: 200 | 202;
}

interface SendEventFormProps {
  onEventSent: (result: CreateEventResult) => void;
  onDeliveriesUpdated?: (eventId: string, deliveries: Delivery[]) => void;
  onInspectDelivery: (delivery: Delivery) => void;
  onCancel: () => void;
}

export function SendEventForm({
  onEventSent,
  onDeliveriesUpdated,
  onInspectDelivery,
  onCancel,
}: SendEventFormProps) {
  const typeInputRef = useRef<HTMLInputElement>(null);
  const idempotencyInputRef = useRef<HTMLInputElement>(null);
  const payloadTextareaRef = useRef<HTMLTextAreaElement>(null);
  const mountedRef = useRef(true);

  const [eventType, setEventType] = useState<string>('order.created');
  const [payloadText, setPayloadText] = useState<string>(() =>
    JSON.stringify(SAMPLE_PAYLOADS['order.created'], null, 2),
  );
  const [idempotencyKey, setIdempotencyKey] = useState<string>('');
  const [typeTouched, setTypeTouched] = useState(false);
  const [submittedOnce, setSubmittedOnce] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState<IdempotencyConflictState | null>(null);
  const [submittingMode, setSubmittingMode] = useState<'single' | 'twice' | null>(null);
  const [sendTwiceStep, setSendTwiceStep] = useState<1 | 2 | null>(null);
  const [sendTwiceSummary, setSendTwiceSummary] = useState<SendTwiceSummary | null>(null);
  const [lastResult, setLastResult] = useState<CreateEventResult | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    typeInputRef.current?.focus();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const typeError = useMemo(() => validateEventTypeValue(eventType), [eventType]);
  const keyError = useMemo(
    () => validateIdempotencyKeyValue(idempotencyKey),
    [idempotencyKey],
  );
  const parsedPayload = useMemo(() => parseEventJsonText(payloadText), [payloadText]);

  const showTypeError = (typeTouched || submittedOnce) && Boolean(typeError);
  const showPayloadError = !parsedPayload.valid;
  const submitting = submittingMode !== null;

  const activeEventId = lastResult?.response.event.id ?? null;
  const hasActiveDeliveries = Boolean(
    lastResult?.response.deliveries.some((delivery) =>
      isActiveDeliveryState(delivery.state),
    ),
  );

  useEffect(() => {
    if (!activeEventId || !hasActiveDeliveries) return;

    let cancelled = false;
    let inFlight = false;

    const pollDeliveries = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const res = await apiClient.listDeliveries({
          event_id: activeEventId,
          limit: 200,
        });
        if (cancelled || !mountedRef.current) return;

        let nextDeliveriesSnapshot: Delivery[] | null = null;
        setLastResult((prev) => {
          if (!prev || prev.response.event.id !== activeEventId) {
            return prev;
          }
          const merged = mergeDeliveriesById(prev.response.deliveries, res.data);
          nextDeliveriesSnapshot = merged;
          return {
            ...prev,
            response: {
              ...prev.response,
              deliveries: merged,
            },
          };
        });
        setPollError(null);
        if (nextDeliveriesSnapshot) {
          onDeliveriesUpdated?.(activeEventId, nextDeliveriesSnapshot);
        }
      } catch (err: unknown) {
        if (!cancelled && mountedRef.current) {
          setPollError(
            err instanceof Error ? err.message : 'Unable to refresh delivery status.',
          );
        }
      } finally {
        inFlight = false;
      }
    };

    const timerId = window.setInterval(() => {
      void pollDeliveries();
    }, LIVE_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timerId);
    };
  }, [activeEventId, hasActiveDeliveries, onDeliveriesUpdated]);

  const clearFeedback = () => {
    setSubmitError(null);
    setConflictError(null);
    setSendTwiceSummary(null);
    setPollError(null);
  };

  const handleLoadSample = (sampleType: (typeof EVENT_TYPE_SUGGESTIONS)[number]) => {
    setEventType(sampleType);
    setPayloadText(JSON.stringify(SAMPLE_PAYLOADS[sampleType], null, 2));
    clearFeedback();
  };

  const handlePrettify = () => {
    if (!parsedPayload.valid || !parsedPayload.data) {
      setSubmitError(parsedPayload.error ?? 'Fix invalid JSON before prettifying.');
      payloadTextareaRef.current?.focus();
      return;
    }
    setPayloadText(JSON.stringify(parsedPayload.data, null, 2));
    setSubmitError(null);
  };

  const handleGenerateKey = () => {
    setIdempotencyKey(generateIdempotencyKey());
    clearFeedback();
  };

  const handleClearKey = () => {
    setIdempotencyKey('');
    clearFeedback();
  };

  const handleFormKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  const validateBeforeSend = (): {
    type: string;
    data: Record<string, unknown>;
    trimmedKey: string;
  } | null => {
    setSubmittedOnce(true);
    setTypeTouched(true);

    if (typeError) {
      setSubmitError(typeError);
      typeInputRef.current?.focus();
      return null;
    }

    if (keyError) {
      setSubmitError(keyError);
      idempotencyInputRef.current?.focus();
      return null;
    }

    if (!parsedPayload.valid || !parsedPayload.data) {
      setSubmitError(parsedPayload.error ?? 'Payload must be valid JSON.');
      payloadTextareaRef.current?.focus();
      return null;
    }

    return {
      type: eventType.trim(),
      data: parsedPayload.data,
      trimmedKey: idempotencyKey.trim(),
    };
  };

  const handleDispatchError = (err: unknown, usedKey?: string) => {
    if (!mountedRef.current) return;
    if (err instanceof ApiHttpError) {
      if (err.status === 409 || err.code === 'idempotency_conflict') {
        setSubmitError(null);
        setConflictError({
          key: usedKey ?? (idempotencyKey.trim() || '(unknown key)'),
          serverMessage: err.message,
        });
        return;
      }
      const detailMsg = err.details.map((d) => `${d.field}: ${d.message}`).join('; ');
      setSubmitError(detailMsg ? `${err.message} (${detailMsg})` : err.message);
      return;
    }
    setSubmitError(err instanceof Error ? err.message : 'Failed to send event.');
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;

    const validated = validateBeforeSend();
    if (!validated) return;

    clearFeedback();
    setSubmittingMode('single');

    try {
      const result = await apiClient.createEvent(
        { type: validated.type, data: validated.data },
        validated.trimmedKey ? { idempotencyKey: validated.trimmedKey } : undefined,
      );
      if (!mountedRef.current) return;
      setLastResult(result);
      onEventSent(result);
    } catch (err: unknown) {
      handleDispatchError(err, validated.trimmedKey || undefined);
    } finally {
      if (mountedRef.current) {
        setSubmittingMode(null);
      }
    }
  };

  const handleSendTwice = async () => {
    if (submitting) return;

    const validated = validateBeforeSend();
    if (!validated) return;

    const effectiveKey = validated.trimmedKey || generateIdempotencyKey();
    if (!validated.trimmedKey) {
      setIdempotencyKey(effectiveKey);
    }

    clearFeedback();
    setSubmittingMode('twice');
    setSendTwiceStep(1);

    try {
      const firstResult = await apiClient.createEvent(
        { type: validated.type, data: validated.data },
        { idempotencyKey: effectiveKey },
      );
      if (!mountedRef.current) return;
      setLastResult(firstResult);
      onEventSent(firstResult);

      setSendTwiceStep(2);
      const secondResult = await apiClient.createEvent(
        { type: validated.type, data: validated.data },
        { idempotencyKey: effectiveKey },
      );
      if (!mountedRef.current) return;
      setLastResult(secondResult);
      onEventSent(secondResult);
      setSendTwiceSummary({
        key: effectiveKey,
        firstStatus: firstResult.status,
        secondStatus: secondResult.status,
      });
    } catch (err: unknown) {
      handleDispatchError(err, effectiveKey);
    } finally {
      if (mountedRef.current) {
        setSubmittingMode(null);
        setSendTwiceStep(null);
      }
    }
  };

  return (
    <div className="space-y-5">
      <form
        onSubmit={(e) => void handleSubmit(e)}
        onKeyDown={handleFormKeyDown}
        noValidate
        className="space-y-4"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-[var(--hr-text)]">
              Send Test Event
            </h2>
            <p className="mt-0.5 text-xs text-[var(--hr-text-subtle)]">
              Queues asynchronous delivery to matching active endpoints via POST /v1/events.
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close send event panel"
            className="rounded-md p-1 text-[var(--hr-text-subtle)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {conflictError && (
          <div
            role="alert"
            className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-950 dark:text-amber-100"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-300"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="font-semibold">
                  Idempotency key conflict (HTTP 409)
                </p>
                <p className="leading-relaxed text-amber-900 dark:text-amber-200">
                  The key{' '}
                  <code className="rounded bg-amber-500/15 px-1 py-0.5 font-mono text-[11px]">
                    {conflictError.key}
                  </code>{' '}
                  was already used for a different event type or JSON payload. To protect
                  against accidental mismatches, HookRelay blocked this request and kept
                  the original event unchanged.
                </p>
                <p className="leading-relaxed text-amber-900/90 dark:text-amber-200/90">
                  Generate a new key or clear the field to send this as a new event, or
                  restore the original payload to retrieve the original event.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pl-6">
              <button
                type="button"
                onClick={handleGenerateKey}
                className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-[var(--hr-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)]"
              >
                <KeyRound className="h-3 w-3" aria-hidden="true" />
                Generate new key
              </button>
              <button
                type="button"
                onClick={handleClearKey}
                className="rounded-md border border-amber-500/30 bg-transparent px-2.5 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-500/10 dark:text-amber-200"
              >
                Clear key
              </button>
            </div>
          </div>
        )}

        {submitError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-800 dark:text-rose-200"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{submitError}</span>
          </div>
        )}

        <div>
          <label
            htmlFor="event-type"
            className="block text-xs font-medium text-[var(--hr-text)]"
          >
            Event Type <span className="text-rose-600 dark:text-rose-400">*</span>
          </label>
          <input
            ref={typeInputRef}
            id="event-type"
            name="type"
            type="text"
            list="event-type-suggestions"
            value={eventType}
            onChange={(e) => {
              setEventType(e.target.value);
              clearFeedback();
            }}
            onBlur={() => setTypeTouched(true)}
            placeholder="order.created"
            aria-invalid={showTypeError}
            aria-describedby={showTypeError ? 'event-type-error' : 'event-type-hint'}
            className="mt-1.5 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-2 font-mono text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)]"
          />
          <datalist id="event-type-suggestions">
            {EVENT_TYPE_SUGGESTIONS.map((suggestion) => (
              <option key={suggestion} value={suggestion} />
            ))}
          </datalist>

          <div
            className="mt-2 flex flex-wrap items-center gap-1.5"
            aria-label="Event type suggestions"
          >
            {EVENT_TYPE_SUGGESTIONS.map((suggestion) => {
              const active = eventType.trim() === suggestion;
              return (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => {
                    setEventType(suggestion);
                    clearFeedback();
                  }}
                  className={
                    active
                      ? 'rounded-md border border-[var(--hr-accent)]/40 bg-[var(--hr-accent-soft)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--hr-accent-text)]'
                      : 'rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-[11px] text-[var(--hr-text-muted)] hover:border-[var(--hr-border-strong)] hover:text-[var(--hr-text)]'
                  }
                >
                  {suggestion}
                </button>
              );
            })}
          </div>

          {showTypeError ? (
            <p
              id="event-type-error"
              role="alert"
              className="mt-1 text-xs text-rose-600 dark:text-rose-300"
            >
              {typeError}
            </p>
          ) : (
            <p id="event-type-hint" className="mt-1 text-[11px] text-[var(--hr-text-subtle)]">
              Matches active endpoints subscribing to this type or wildcard (*).
            </p>
          )}
        </div>

        <div>
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="event-idempotency-key"
              className="block text-xs font-medium text-[var(--hr-text)]"
            >
              Idempotency-Key{' '}
              <span className="font-normal text-[var(--hr-text-subtle)]">(optional)</span>
            </label>
            <div className="flex items-center gap-1.5">
              {idempotencyKey.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearKey}
                  className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--hr-text-subtle)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)]"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={handleGenerateKey}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--hr-text-muted)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)]"
              >
                <KeyRound className="h-3 w-3" aria-hidden="true" />
                Generate
              </button>
            </div>
          </div>
          <input
            ref={idempotencyInputRef}
            id="event-idempotency-key"
            name="idempotencyKey"
            type="text"
            maxLength={MAX_IDEMPOTENCY_KEY_LENGTH}
            value={idempotencyKey}
            onChange={(e) => {
              setIdempotencyKey(e.target.value);
              clearFeedback();
            }}
            placeholder="e.g. idem_order_9104"
            aria-invalid={Boolean(keyError)}
            aria-describedby={keyError ? 'idempotency-key-error' : 'idempotency-key-hint'}
            className="mt-1.5 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-1.5 font-mono text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)]"
          />
          {keyError ? (
            <p
              id="idempotency-key-error"
              role="alert"
              className="mt-1 text-xs text-rose-600 dark:text-rose-300"
            >
              {keyError}
            </p>
          ) : (
            <p
              id="idempotency-key-hint"
              className="mt-1 text-[11px] text-[var(--hr-text-subtle)]"
            >
              Reuse a key with the same payload to return the original event, or click Send
              twice to test duplicate protection.
            </p>
          )}
        </div>

        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="event-payload"
              className="block text-xs font-medium text-[var(--hr-text)]"
            >
              JSON Payload <span className="text-rose-600 dark:text-rose-400">*</span>
            </label>
            <button
              type="button"
              onClick={handlePrettify}
              disabled={!parsedPayload.valid}
              title={
                parsedPayload.valid
                  ? 'Format JSON with 2-space indentation'
                  : 'Fix JSON syntax before prettifying'
              }
              className="inline-flex items-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-1 text-[11px] font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Braces className="h-3 w-3" aria-hidden="true" />
              Prettify
            </button>
          </div>

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-[var(--hr-text-subtle)]">Samples:</span>
            {EVENT_TYPE_SUGGESTIONS.map((sampleKey) => (
              <button
                key={sampleKey}
                type="button"
                onClick={() => handleLoadSample(sampleKey)}
                className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-0.5 font-mono text-[11px] text-[var(--hr-text-muted)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)]"
              >
                {sampleKey}
              </button>
            ))}
          </div>

          <textarea
            ref={payloadTextareaRef}
            id="event-payload"
            name="data"
            rows={8}
            spellCheck={false}
            value={payloadText}
            onChange={(e) => {
              setPayloadText(e.target.value);
              clearFeedback();
            }}
            aria-invalid={showPayloadError}
            aria-describedby="event-payload-validation"
            className={
              showPayloadError
                ? 'mt-1.5 w-full rounded-lg border border-rose-500/60 bg-[var(--hr-code-bg)] p-3 font-mono text-xs leading-relaxed text-[var(--hr-text)] focus:border-rose-500'
                : 'mt-1.5 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-code-bg)] p-3 font-mono text-xs leading-relaxed text-[var(--hr-text)] focus:border-[var(--hr-accent)]'
            }
          />

          <div
            id="event-payload-validation"
            aria-live="polite"
            className="mt-1.5 flex items-start justify-between gap-2 text-[11px]"
          >
            {parsedPayload.valid ? (
              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Valid JSON object
              </span>
            ) : (
              <span className="inline-flex items-start gap-1 text-rose-600 dark:text-rose-300">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{parsedPayload.error}</span>
              </span>
            )}
            <span className="shrink-0 font-mono tabular-nums text-[var(--hr-text-subtle)]">
              {parsedPayload.byteSize.toLocaleString()} /{' '}
              {(MAX_EVENT_DATA_BYTES / 1024).toFixed(0)} KB
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--hr-border)] pt-3">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleSendTwice()}
            disabled={submitting}
            aria-busy={submittingMode === 'twice'}
            title="Send this event twice with the same Idempotency-Key to demonstrate duplicate protection"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hr-border-strong)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-semibold text-[var(--hr-text)] transition-colors hover:bg-[var(--hr-panel-muted)] disabled:opacity-50"
          >
            {submittingMode === 'twice' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <CopyPlus className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {submittingMode === 'twice'
              ? `Sending ${sendTwiceStep ?? 1}/2…`
              : 'Send twice'}
          </button>
          <button
            type="submit"
            disabled={submitting}
            aria-busy={submittingMode === 'single'}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-slate-950"
          >
            {submittingMode === 'single' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {submittingMode === 'single' ? 'Queueing…' : 'Send Event'}
          </button>
        </div>
      </form>

      {lastResult && (
        <section
          aria-label="Returned deliveries"
          aria-live="polite"
          className="space-y-3 border-t border-[var(--hr-border)] pt-4"
        >
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
                  Deliveries ({lastResult.response.deliveries.length})
                </h3>
                <span className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-[var(--hr-text-muted)]">
                  HTTP {lastResult.status}
                </span>
              </div>

              {hasActiveDeliveries && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-500" />
                  Live updating
                </span>
              )}
            </div>

            {lastResult.replayed && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-sky-500/35 bg-sky-500/10 px-2.5 py-2 text-xs text-sky-900 dark:text-sky-100">
                <span className="inline-flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] font-semibold text-sky-800 dark:text-sky-200">
                  <Repeat className="h-3 w-3" aria-hidden="true" />
                  Duplicate request: original returned
                </span>
                <span className="font-mono text-[11px] text-sky-700 dark:text-sky-300">
                  Idempotent-Replayed: true
                </span>
              </div>
            )}

            {sendTwiceSummary && (
              <p className="font-mono text-[11px] text-[var(--hr-text-muted)]">
                Demo sent twice with {sendTwiceSummary.key}: #1 HTTP{' '}
                {sendTwiceSummary.firstStatus} · #2 HTTP {sendTwiceSummary.secondStatus}
              </p>
            )}

            <p className="font-mono text-[11px] text-[var(--hr-text-muted)]">
              {lastResult.response.event.type} · {lastResult.response.event.id.slice(0, 8)}
            </p>
          </div>

          {pollError && (
            <p className="text-[11px] text-amber-700 dark:text-amber-300">
              Live refresh delayed: {pollError}
            </p>
          )}

          {lastResult.response.deliveries.length === 0 ? (
            <div className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3 text-xs text-[var(--hr-text-muted)]">
              Event stored, but no active endpoints matched{' '}
              <span className="font-mono font-medium">{lastResult.response.event.type}</span>.
            </div>
          ) : (
            <div className="space-y-2.5">
              {lastResult.response.deliveries.map((delivery) => (
                <div
                  key={delivery.id}
                  className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <DeliveryStateBadge state={delivery.state} />
                      <ErrorClassBadge errorClass={delivery.last_error_class} />
                    </div>
                    <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums text-[var(--hr-text-subtle)]">
                      <span>
                        {delivery.attempt_count}/{delivery.max_attempts} att
                      </span>
                      <span>HTTP {delivery.last_http_status ?? '—'}</span>
                      <span>
                        {delivery.last_duration_ms !== null
                          ? `${delivery.last_duration_ms} ms`
                          : '—'}
                      </span>
                    </div>
                  </div>

                  <p className="mt-1.5 break-all font-mono text-xs font-medium text-[var(--hr-text)]">
                    {delivery.endpoint_url}
                  </p>

                  <p className="mt-1 text-xs text-[var(--hr-text-muted)]">
                    {describeDeliveryStatus(delivery)}
                  </p>

                  <div className="mt-2 flex justify-end">
                    <button
                      type="button"
                      onClick={() => onInspectDelivery(delivery)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--hr-accent-text)] hover:underline"
                    >
                      Inspect attempts
                      <ChevronRight className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
