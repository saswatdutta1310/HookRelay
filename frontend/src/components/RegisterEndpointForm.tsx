import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Loader2, Plus, X, AlertCircle } from 'lucide-react';
import { apiClient } from '../api/client';
import {
  ApiHttpError,
  EVENT_TYPE_REGEX,
  type CreateEndpointRequest,
  type CreateEndpointResponse,
} from '../api/types';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_DESCRIPTION_LENGTH,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  validateCreateEndpointInput,
} from '../api/validation';

interface RegisterEndpointFormProps {
  onCreated: (response: CreateEndpointResponse) => void;
  onCancel: () => void;
}

type FieldName = 'url' | 'description' | 'event_types' | 'timeout_ms';

export function RegisterEndpointForm({
  onCreated,
  onCancel,
}: RegisterEndpointFormProps) {
  const urlInputRef = useRef<HTMLInputElement>(null);

  const [url, setUrl] = useState('');
  const [description, setDescription] = useState('');
  const [eventTypes, setEventTypes] = useState<string[]>([]);
  const [eventTypeInput, setEventTypeInput] = useState('');
  const [timeoutRaw, setTimeoutRaw] = useState(String(DEFAULT_TIMEOUT_MS));

  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldName, string>>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    urlInputRef.current?.focus();
  }, []);

  const parsePendingEventTypes = (raw: string, existing: string[]) => {
    const tokens = raw
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean);

    if (tokens.length === 0) {
      return { next: existing, error: null };
    }

    for (const token of tokens) {
      if (!EVENT_TYPE_REGEX.test(token)) {
        return {
          next: existing,
          error: `Invalid event type "${token}". Use 1–100 chars matching [a-zA-Z0-9._-].`,
        };
      }
    }

    const merged = [...existing];
    for (const token of tokens) {
      if (!merged.includes(token)) {
        merged.push(token);
      }
    }
    return { next: merged, error: null };
  };

  const commitEventTypeTokens = () => {
    const { next, error } = parsePendingEventTypes(eventTypeInput, eventTypes);
    if (error) {
      setFieldErrors((prev) => ({ ...prev, event_types: error }));
      return;
    }
    setEventTypes(next);
    setEventTypeInput('');
    setFieldErrors((prev) => ({ ...prev, event_types: undefined }));
  };

  const handleEventTypeKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if ((e.key === 'Enter' || e.key === ',') && eventTypeInput.trim().length > 0) {
      e.preventDefault();
      commitEventTypeTokens();
    } else if (e.key === 'Backspace' && eventTypeInput === '' && eventTypes.length > 0) {
      setEventTypes((prev) => prev.slice(0, -1));
    }
  };

  const handleRemoveEventType = (tag: string) => {
    setEventTypes((prev) => prev.filter((item) => item !== tag));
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

    const { next: finalEventTypes, error: tokenError } = parsePendingEventTypes(
      eventTypeInput,
      eventTypes,
    );
    if (tokenError) {
      setFieldErrors((prev) => ({ ...prev, event_types: tokenError }));
      return;
    }
    if (eventTypeInput.trim()) {
      setEventTypes(finalEventTypes);
      setEventTypeInput('');
    }

    const parsedTimeout = Number(timeoutRaw);
    const errors: Partial<Record<FieldName, string>> = {};

    if (!timeoutRaw.trim() || !Number.isInteger(parsedTimeout)) {
      errors.timeout_ms = `Timeout must be a whole number between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} ms.`;
    }

    const payload: CreateEndpointRequest = {
      url: url.trim(),
      description: description.trim(),
      event_types: finalEventTypes,
      timeout_ms: Number.isInteger(parsedTimeout) ? parsedTimeout : -1,
    };

    const specDetails = validateCreateEndpointInput(payload);
    for (const detail of specDetails) {
      const key = detail.field as FieldName;
      if (!errors[key]) {
        errors[key] = detail.message;
      }
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setSubmitError('Please fix the highlighted fields before registering.');
      return;
    }

    setFieldErrors({});
    setSubmitError(null);
    setSubmitting(true);

    try {
      const created = await apiClient.createEndpoint(payload);
      onCreated(created);
    } catch (err: unknown) {
      if (err instanceof ApiHttpError) {
        const mapped: Partial<Record<FieldName, string>> = {};
        for (const detail of err.details) {
          const key = detail.field as FieldName;
          if (!mapped[key]) {
            mapped[key] = detail.message;
          }
        }
        setFieldErrors(mapped);
        setSubmitError(err.message);
      } else {
        setSubmitError(err instanceof Error ? err.message : 'Failed to register endpoint.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      onKeyDown={handleFormKeyDown}
      noValidate
      className="space-y-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-[var(--hr-text)]">
            Register Webhook Endpoint
          </h2>
          <p className="mt-0.5 text-xs text-[var(--hr-text-subtle)]">
            Creates an active M1 destination and issues a one-time signing secret.
          </p>
        </div>
        <button
          type="button"
          onClick={onCancel}
          aria-label="Close registration form"
          className="rounded-md p-1 text-[var(--hr-text-subtle)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)]"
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
          htmlFor="endpoint-url"
          className="block text-xs font-medium text-[var(--hr-text)]"
        >
          Destination URL <span className="text-rose-600 dark:text-rose-400">*</span>
        </label>
        <input
          ref={urlInputRef}
          id="endpoint-url"
          name="url"
          type="url"
          required
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://api.example.com/webhooks/hookrelay"
          aria-invalid={Boolean(fieldErrors.url)}
          aria-describedby={fieldErrors.url ? 'endpoint-url-error' : 'endpoint-url-hint'}
          className="mt-1.5 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-2 font-mono text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)]"
        />
        {fieldErrors.url ? (
          <p id="endpoint-url-error" role="alert" className="mt-1 text-xs text-rose-600 dark:text-rose-300">
            {fieldErrors.url}
          </p>
        ) : (
          <p id="endpoint-url-hint" className="mt-1 text-[11px] text-[var(--hr-text-subtle)]">
            http:// or https://, max 2,048 chars, no embedded credentials (user:pass@).
          </p>
        )}
      </div>

      <div>
        <div className="flex items-center justify-between">
          <label
            htmlFor="endpoint-description"
            className="block text-xs font-medium text-[var(--hr-text)]"
          >
            Description
          </label>
          <span className="font-mono text-[11px] text-[var(--hr-text-subtle)]">
            {description.length}/{MAX_DESCRIPTION_LENGTH}
          </span>
        </div>
        <input
          id="endpoint-description"
          name="description"
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Order fulfillment worker"
          aria-invalid={Boolean(fieldErrors.description)}
          aria-describedby={fieldErrors.description ? 'endpoint-description-error' : undefined}
          className="mt-1.5 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-2 text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)]"
        />
        {fieldErrors.description && (
          <p
            id="endpoint-description-error"
            role="alert"
            className="mt-1 text-xs text-rose-600 dark:text-rose-300"
          >
            {fieldErrors.description}
          </p>
        )}
      </div>

      <div>
        <label
          htmlFor="endpoint-event-types"
          className="block text-xs font-medium text-[var(--hr-text)]"
        >
          Event Types
        </label>
        <div className="mt-1.5 flex gap-2">
          <input
            id="endpoint-event-types"
            name="event_types"
            type="text"
            value={eventTypeInput}
            onChange={(e) => setEventTypeInput(e.target.value)}
            onKeyDown={handleEventTypeKeyDown}
            placeholder="order.created (Enter or comma)"
            aria-invalid={Boolean(fieldErrors.event_types)}
            aria-describedby={
              fieldErrors.event_types ? 'endpoint-event-types-error' : 'endpoint-event-types-hint'
            }
            className="min-w-0 flex-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-2 font-mono text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)]"
          />
          <button
            type="button"
            onClick={commitEventTypeTokens}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-2 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add
          </button>
        </div>

        {eventTypes.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Selected event types">
            {eventTypes.map((tag) => (
              <li
                key={tag}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-[11px] text-[var(--hr-text)]"
              >
                <span>{tag}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveEventType(tag)}
                  aria-label={`Remove ${tag}`}
                  className="rounded text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)] focus-visible:outline-2 focus-visible:outline-[var(--hr-accent)]"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}

        {fieldErrors.event_types ? (
          <p
            id="endpoint-event-types-error"
            role="alert"
            className="mt-1 text-xs text-rose-600 dark:text-rose-300"
          >
            {fieldErrors.event_types}
          </p>
        ) : (
          <p
            id="endpoint-event-types-hint"
            className="mt-1 text-[11px] text-[var(--hr-text-subtle)]"
          >
            Leave empty to subscribe to all events. Allowed characters: a-z, A-Z, 0-9, ., _, -.
          </p>
        )}
      </div>

      <div>
        <label
          htmlFor="endpoint-timeout"
          className="block text-xs font-medium text-[var(--hr-text)]"
        >
          Delivery Timeout (ms)
        </label>
        <input
          id="endpoint-timeout"
          name="timeout_ms"
          type="number"
          min={MIN_TIMEOUT_MS}
          max={MAX_TIMEOUT_MS}
          step={500}
          value={timeoutRaw}
          onChange={(e) => setTimeoutRaw(e.target.value)}
          aria-invalid={Boolean(fieldErrors.timeout_ms)}
          aria-describedby={
            fieldErrors.timeout_ms ? 'endpoint-timeout-error' : 'endpoint-timeout-hint'
          }
          className="mt-1.5 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-2 font-mono text-xs text-[var(--hr-text)] focus:border-[var(--hr-accent)]"
        />
        {fieldErrors.timeout_ms ? (
          <p
            id="endpoint-timeout-error"
            role="alert"
            className="mt-1 text-xs text-rose-600 dark:text-rose-300"
          >
            {fieldErrors.timeout_ms}
          </p>
        ) : (
          <p id="endpoint-timeout-hint" className="mt-1 text-[11px] text-[var(--hr-text-subtle)]">
            Integer between {MIN_TIMEOUT_MS} and {MAX_TIMEOUT_MS} ms (default {DEFAULT_TIMEOUT_MS}).
          </p>
        )}
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-[var(--hr-border)] pt-3">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)]"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={submitting}
          aria-busy={submitting}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)] dark:text-slate-950"
        >
          {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
          {submitting ? 'Registering…' : 'Register Endpoint'}
        </button>
      </div>
    </form>
  );
}
