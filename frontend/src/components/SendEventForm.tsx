import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  Braces,
  CheckCircle2,
  ChevronRight,
  KeyRound,
  Loader2,
  Send,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import {
  ApiHttpError,
  ERROR_CLASS_EXPLANATIONS,
  type CreateEventResult,
  type Delivery,
} from '../api/types';
import {
  MAX_EVENT_DATA_BYTES,
  parseEventJsonText,
  validateEventTypeValue,
} from '../api/validation';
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

interface SendEventFormProps {
  onEventSent: (result: CreateEventResult) => void;
  onInspectDelivery: (delivery: Delivery) => void;
  onCancel: () => void;
}

export function SendEventForm({
  onEventSent,
  onInspectDelivery,
  onCancel,
}: SendEventFormProps) {
  const typeInputRef = useRef<HTMLInputElement>(null);
  const payloadTextareaRef = useRef<HTMLTextAreaElement>(null);

  const [eventType, setEventType] = useState<string>('order.created');
  const [payloadText, setPayloadText] = useState<string>(() =>
    JSON.stringify(SAMPLE_PAYLOADS['order.created'], null, 2),
  );
  const [idempotencyKey, setIdempotencyKey] = useState<string>('');
  const [typeTouched, setTypeTouched] = useState(false);
  const [submittedOnce, setSubmittedOnce] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<CreateEventResult | null>(null);

  useEffect(() => {
    typeInputRef.current?.focus();
  }, []);

  const typeError = useMemo(() => validateEventTypeValue(eventType), [eventType]);
  const parsedPayload = useMemo(() => parseEventJsonText(payloadText), [payloadText]);

  const showTypeError = (typeTouched || submittedOnce) && Boolean(typeError);
  const showPayloadError = !parsedPayload.valid;

  const handleLoadSample = (sampleType: (typeof EVENT_TYPE_SUGGESTIONS)[number]) => {
    setEventType(sampleType);
    setPayloadText(JSON.stringify(SAMPLE_PAYLOADS[sampleType], null, 2));
    setSubmitError(null);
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
    setIdempotencyKey(`idem_${crypto.randomUUID().slice(0, 12)}`);
    setSubmitError(null);
  };

  const handleFormKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;

    setSubmittedOnce(true);
    setTypeTouched(true);

    if (typeError) {
      setSubmitError(typeError);
      typeInputRef.current?.focus();
      return;
    }

    if (!parsedPayload.valid || !parsedPayload.data) {
      setSubmitError(parsedPayload.error ?? 'Payload must be valid JSON.');
      payloadTextareaRef.current?.focus();
      return;
    }

    setSubmitError(null);
    setSubmitting(true);

    try {
      const trimmedKey = idempotencyKey.trim();
      const result = await apiClient.createEvent(
        {
          type: eventType.trim(),
          data: parsedPayload.data,
        },
        trimmedKey ? { idempotencyKey: trimmedKey } : undefined,
      );
      setLastResult(result);
      onEventSent(result);
    } catch (err: unknown) {
      if (err instanceof ApiHttpError) {
        const detailMsg = err.details.map((d) => `${d.field}: ${d.message}`).join('; ');
        setSubmitError(detailMsg ? `${err.message} (${detailMsg})` : err.message);
      } else {
        setSubmitError(err instanceof Error ? err.message : 'Failed to send event.');
      }
    } finally {
      setSubmitting(false);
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
              setSubmitError(null);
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

          <div className="mt-2 flex flex-wrap items-center gap-1.5" aria-label="Event type suggestions">
            {EVENT_TYPE_SUGGESTIONS.map((suggestion) => {
              const active = eventType.trim() === suggestion;
              return (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => {
                    setEventType(suggestion);
                    setSubmitError(null);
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
            <p id="event-type-error" role="alert" className="mt-1 text-xs text-rose-600 dark:text-rose-300">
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
              Idempotency-Key <span className="font-normal text-[var(--hr-text-subtle)]">(optional)</span>
            </label>
            <button
              type="button"
              onClick={handleGenerateKey}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--hr-text-muted)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)]"
            >
              <KeyRound className="h-3 w-3" aria-hidden="true" />
              Generate
            </button>
          </div>
          <input
            id="event-idempotency-key"
            name="idempotencyKey"
            type="text"
            maxLength={255}
            value={idempotencyKey}
            onChange={(e) => {
              setIdempotencyKey(e.target.value);
              setSubmitError(null);
            }}
            placeholder="e.g. idem_order_9104"
            className="mt-1.5 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-1.5 font-mono text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)]"
          />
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
              setSubmitError(null);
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
            <span className="shrink-0 font-mono text-[var(--hr-text-subtle)]">
              {parsedPayload.byteSize.toLocaleString()} /{' '}
              {(MAX_EVENT_DATA_BYTES / 1024).toFixed(0)} KB
            </span>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--hr-border)] pt-3">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            aria-busy={submitting}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-slate-950"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {submitting ? 'Queueing…' : 'Send Event'}
          </button>
        </div>
      </form>

      {lastResult && (
        <section
          aria-label="Returned deliveries"
          className="space-y-3 border-t border-[var(--hr-border)] pt-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
                  Queued Deliveries ({lastResult.response.deliveries.length})
                </h3>
                {lastResult.replayed && (
                  <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-700 dark:text-sky-300">
                    Idempotent-Replayed
                  </span>
                )}
              </div>
              <p className="mt-0.5 font-mono text-[11px] text-[var(--hr-text-muted)]">
                {lastResult.response.event.type} · {lastResult.response.event.id.slice(0, 8)}
              </p>
            </div>
          </div>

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
                    <div className="flex items-center gap-2 font-mono text-[11px] text-[var(--hr-text-subtle)]">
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
                    {delivery.last_error_class
                      ? ERROR_CLASS_EXPLANATIONS[delivery.last_error_class]
                      : 'Queued for background worker delivery.'}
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
