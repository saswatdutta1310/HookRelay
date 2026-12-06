import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FlaskConical,
  Inbox,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  ShieldBan,
  Sliders,
  Trash2,
} from 'lucide-react';
import { apiClient } from '../api/client';
import {
  buildReceiverUrl,
  RECEIVER_BASE_URL,
  receiverClient,
  validateReceiverName,
  type NamedRecordedRequest,
  type ReceiverConfig,
} from '../api/receiver';
import {
  ApiHttpError,
  type CreateEndpointResponse,
  type Endpoint,
} from '../api/types';
import { formatTimestamp } from '../utils/format';
import { OneTimeSecretCard } from './OneTimeSecretCard';

const RECEIVER_NAME_PRESETS = ['demo', 'chaos', 'slow-erp'] as const;

const FAIL_STATUS_OPTIONS: Array<{ code: number; label: string }> = [
  { code: 500, label: '500 Internal Server Error' },
  { code: 502, label: '502 Bad Gateway' },
  { code: 503, label: '503 Service Unavailable' },
  { code: 429, label: '429 Too Many Requests' },
  { code: 400, label: '400 Bad Request' },
  { code: 404, label: '404 Not Found' },
  { code: 422, label: '422 Unprocessable Entity' },
];

const RECEIVED_POLL_INTERVAL_MS = 1500;

function formatBodyPreview(rawBody: string): string {
  if (!rawBody) return '<empty>';
  try {
    return JSON.stringify(JSON.parse(rawBody), null, 2);
  } catch {
    return rawBody;
  }
}

interface LabPanelProps {
  endpoints: Endpoint[];
  onEndpointCreated: (created: CreateEndpointResponse) => void;
  onOpenSendEvent: () => void;
  onNotify: (
    variant: 'success' | 'info' | 'warning' | 'error',
    title: string,
    message?: string,
  ) => void;
}

export function LabPanel({
  endpoints,
  onEndpointCreated,
  onOpenSendEvent,
  onNotify,
}: LabPanelProps) {
  const [receiverName, setReceiverName] = useState<string>('demo');
  const [config, setConfig] = useState<ReceiverConfig>({
    failure_rate: 0,
    fail_status: 500,
    latency_ms: 0,
    signing_secret: null,
    reject_invalid: false,
  });
  const [configState, setConfigState] = useState<'loading' | 'saving' | 'synced' | 'error'>(
    'loading',
  );
  const [configError, setConfigError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  const [received, setReceived] = useState<NamedRecordedRequest[]>([]);
  const [receivedCount, setReceivedCount] = useState<number>(0);
  const [loadingReceived, setLoadingReceived] = useState<boolean>(true);
  const [receivedError, setReceivedError] = useState<string | null>(null);
  const [autoPoll, setAutoPoll] = useState<boolean>(true);
  const [clearingLog, setClearingLog] = useState<boolean>(false);

  const [creatingEndpoint, setCreatingEndpoint] = useState<boolean>(false);
  const [createdSecret, setCreatedSecret] = useState<{
    url: string;
    secret: string;
  } | null>(null);
  const [sessionSecretsByUrl, setSessionSecretsByUrl] = useState<Record<string, string>>({});

  const configSaveTimerRef = useRef<number | null>(null);
  const pollInFlightRef = useRef<boolean>(false);

  const nameError = useMemo(() => validateReceiverName(receiverName), [receiverName]);
  const validName = nameError ? null : receiverName.trim();
  const receiverUrl = validName ? buildReceiverUrl(validName) : null;

  const matchingEndpoints = useMemo(
    () => (receiverUrl ? endpoints.filter((ep) => ep.url === receiverUrl) : []),
    [endpoints, receiverUrl],
  );

  const statusOptions = useMemo(() => {
    const known = FAIL_STATUS_OPTIONS.some((opt) => opt.code === config.fail_status);
    if (known) return FAIL_STATUS_OPTIONS;
    return [
      { code: config.fail_status, label: `${config.fail_status} (custom)` },
      ...FAIL_STATUS_OPTIONS,
    ];
  }, [config.fail_status]);

  const fetchReceiverSnapshot = useCallback(
    async (name: string, includeConfig: boolean) => {
      if (pollInFlightRef.current && !includeConfig) return;
      if (!includeConfig) pollInFlightRef.current = true;
      try {
        if (includeConfig) {
          setConfigState('loading');
          setConfigError(null);
          setLoadingReceived(true);
          const [cfg, rec] = await Promise.all([
            receiverClient.getConfig(name),
            receiverClient.listReceived(name),
          ]);
          setConfig(cfg);
          setConfigState('synced');
          setLastSyncedAt(new Date().toISOString());
          setReceived(rec.data);
          setReceivedCount(rec.count);
          setReceivedError(null);
        } else {
          const rec = await receiverClient.listReceived(name);
          setReceived(rec.data);
          setReceivedCount(rec.count);
          setReceivedError(null);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to reach test receiver.';
        if (includeConfig) {
          setConfigState('error');
          setConfigError(msg);
        }
        setReceivedError(msg);
      } finally {
        if (!includeConfig) pollInFlightRef.current = false;
        setLoadingReceived(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!validName) return;
    if (configSaveTimerRef.current !== null) {
      window.clearTimeout(configSaveTimerRef.current);
      configSaveTimerRef.current = null;
    }
    const loadTimer = window.setTimeout(() => {
      void fetchReceiverSnapshot(validName, true);
    }, 150);

    return () => {
      window.clearTimeout(loadTimer);
    };
  }, [fetchReceiverSnapshot, validName]);

  useEffect(() => {
    if (!validName || !autoPoll) return;
    const intervalId = window.setInterval(() => {
      void fetchReceiverSnapshot(validName, false);
    }, RECEIVED_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [autoPoll, fetchReceiverSnapshot, validName]);

  useEffect(() => {
    return () => {
      if (configSaveTimerRef.current !== null) {
        window.clearTimeout(configSaveTimerRef.current);
      }
    };
  }, []);

  const applyConfigToReceiver = useCallback(
    async (name: string, nextConfig: ReceiverConfig) => {
      setConfigState('saving');
      setConfigError(null);
      try {
        const saved = await receiverClient.updateConfig(name, nextConfig);
        setConfig(saved);
        setConfigState('synced');
        setLastSyncedAt(new Date().toISOString());
        setReceivedError(null);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to apply config.';
        setConfigState('error');
        setConfigError(msg);
      }
    },
    [],
  );

  const scheduleConfigUpdate = (nextConfig: ReceiverConfig, immediate = false) => {
    setConfig(nextConfig);
    if (!validName) return;

    if (configSaveTimerRef.current !== null) {
      window.clearTimeout(configSaveTimerRef.current);
      configSaveTimerRef.current = null;
    }

    if (immediate) {
      void applyConfigToReceiver(validName, nextConfig);
      return;
    }

    setConfigState('saving');
    configSaveTimerRef.current = window.setTimeout(() => {
      configSaveTimerRef.current = null;
      void applyConfigToReceiver(validName, nextConfig);
    }, 200);
  };

  const handleCreateEndpoint = async () => {
    if (!validName || !receiverUrl || creatingEndpoint) return;
    setCreatingEndpoint(true);
    try {
      const created = await apiClient.createEndpoint({
        url: receiverUrl,
        description: `Chaos Lab receiver (${validName})`,
        event_types: [],
        timeout_ms: 5000,
      });
      onEndpointCreated(created);
      setCreatedSecret({ url: created.url, secret: created.secret });
      setSessionSecretsByUrl((prev) => ({ ...prev, [created.url]: created.secret }));
      onNotify(
        'success',
        'Endpoint registered for Lab receiver',
        `Created ${created.url} (5000 ms timeout, all events).`,
      );
    } catch (err: unknown) {
      const msg =
        err instanceof ApiHttpError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to create endpoint.';
      onNotify('error', 'Could not create endpoint', msg);
    } finally {
      setCreatingEndpoint(false);
    }
  };

  const handleClearReceived = async () => {
    if (!validName || clearingLog) return;
    setClearingLog(true);
    try {
      await receiverClient.clearReceived(validName);
      setReceived([]);
      setReceivedCount(0);
      setReceivedError(null);
      onNotify('info', `Cleared /r/${validName}/received log`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to clear log.';
      setReceivedError(msg);
      onNotify('error', 'Failed to clear receiver log', msg);
    } finally {
      setClearingLog(false);
    }
  };

  return (
    <div className="space-y-4 p-4 sm:p-5">
      {receivedError && (
        <div
          role="alert"
          className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-950 dark:text-amber-100"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-300"
              aria-hidden="true"
            />
            <div>
              <p className="font-semibold">Receiver connection issue</p>
              <p className="mt-0.5 leading-relaxed opacity-90">{receivedError}</p>
            </div>
          </div>
          {validName && (
            <button
              type="button"
              onClick={() => void fetchReceiverSnapshot(validName, true)}
              className="rounded-md border border-amber-500/40 bg-[var(--hr-panel)] px-2.5 py-1 font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)]"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {createdSecret && (
        <OneTimeSecretCard
          secret={createdSecret.secret}
          endpointUrl={createdSecret.url}
          onDismiss={() => setCreatedSecret(null)}
        />
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <section
          aria-label="Chaos receiver controls"
          className="space-y-4 rounded-xl border border-[var(--hr-border)] bg-[var(--hr-panel)] p-4 xl:col-span-5"
        >
          <div className="flex items-start justify-between gap-2 border-b border-[var(--hr-border)] pb-3">
            <div className="flex items-start gap-2">
              <FlaskConical
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--hr-accent-text)]"
                aria-hidden="true"
              />
              <div>
                <h2 className="text-sm font-semibold text-[var(--hr-text)]">
                  Named Chaos Receiver
                </h2>
                <p className="text-[11px] text-[var(--hr-text-subtle)]">
                  Target <span className="font-mono">{RECEIVER_BASE_URL}</span> with live
                  failure &amp; latency injection.
                </p>
              </div>
            </div>

            <span
              className={
                configState === 'synced'
                  ? 'inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300'
                  : configState === 'error'
                    ? 'inline-flex items-center gap-1 rounded-full border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:text-rose-300'
                    : 'inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300'
              }
            >
              {configState === 'saving' || configState === 'loading' ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : configState === 'synced' ? (
                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
              ) : (
                <AlertCircle className="h-3 w-3" aria-hidden="true" />
              )}
              {configState === 'saving'
                ? 'Applying…'
                : configState === 'loading'
                  ? 'Loading…'
                  : configState === 'synced'
                    ? 'Synced'
                    : 'Error'}
            </span>
          </div>

          <div>
            <label
              htmlFor="lab-receiver-name"
              className="block text-xs font-medium text-[var(--hr-text)]"
            >
              Receiver Name
            </label>
            <input
              id="lab-receiver-name"
              type="text"
              value={receiverName}
              maxLength={64}
              onChange={(e) => setReceiverName(e.target.value)}
              placeholder="demo"
              aria-invalid={Boolean(nameError)}
              aria-describedby={
                nameError ? 'lab-receiver-name-error' : 'lab-receiver-url-preview'
              }
              className="mt-1.5 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-1.5 font-mono text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)]"
            />

            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-[var(--hr-text-subtle)]">Presets:</span>
              {RECEIVER_NAME_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setReceiverName(preset)}
                  className={
                    receiverName.trim() === preset
                      ? 'rounded border border-[var(--hr-accent)]/40 bg-[var(--hr-accent-soft)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--hr-accent-text)]'
                      : 'rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-[11px] text-[var(--hr-text-muted)] hover:text-[var(--hr-text)]'
                  }
                >
                  {preset}
                </button>
              ))}
            </div>

            {nameError ? (
              <p
                id="lab-receiver-name-error"
                role="alert"
                className="mt-1 text-xs text-rose-600 dark:text-rose-300"
              >
                {nameError}
              </p>
            ) : (
              <p
                id="lab-receiver-url-preview"
                className="mt-1.5 break-all font-mono text-[11px] text-[var(--hr-text-muted)]"
              >
                Target URL: <span className="text-[var(--hr-text)]">{receiverUrl}</span>
              </p>
            )}
          </div>

          <div className="space-y-3 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--hr-text)]">
                <Sliders className="h-3.5 w-3.5 text-[var(--hr-accent-text)]" aria-hidden="true" />
                Runtime Chaos Config
              </span>
              {lastSyncedAt && (
                <span className="font-mono text-[10px] text-[var(--hr-text-subtle)]">
                  Updated {new Date(lastSyncedAt).toLocaleTimeString()}
                </span>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <label htmlFor="lab-failure-rate" className="font-medium text-[var(--hr-text)]">
                  failure_rate
                </label>
                <span className="font-mono font-semibold tabular-nums text-[var(--hr-text)]">
                  {Math.round(config.failure_rate * 100)}% ({config.failure_rate.toFixed(2)})
                </span>
              </div>
              <input
                id="lab-failure-rate"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={config.failure_rate}
                disabled={!validName}
                onChange={(e) =>
                  scheduleConfigUpdate({
                    ...config,
                    failure_rate: Number(e.target.value),
                  })
                }
                className="mt-1.5 w-full accent-[var(--hr-accent)]"
              />
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <label htmlFor="lab-latency-ms" className="font-medium text-[var(--hr-text)]">
                  latency_ms
                </label>
                <span className="font-mono font-semibold tabular-nums text-[var(--hr-text)]">
                  {config.latency_ms.toLocaleString()} ms
                </span>
              </div>
              <input
                id="lab-latency-ms"
                type="range"
                min={0}
                max={30000}
                step={100}
                value={config.latency_ms}
                disabled={!validName}
                onChange={(e) =>
                  scheduleConfigUpdate({
                    ...config,
                    latency_ms: Number(e.target.value),
                  })
                }
                className="mt-1.5 w-full accent-[var(--hr-accent)]"
              />
            </div>

            <div>
              <label
                htmlFor="lab-fail-status"
                className="block text-xs font-medium text-[var(--hr-text)]"
              >
                fail_status
              </label>
              <select
                id="lab-fail-status"
                value={config.fail_status}
                disabled={!validName}
                onChange={(e) =>
                  scheduleConfigUpdate(
                    {
                      ...config,
                      fail_status: Number(e.target.value),
                    },
                    true,
                  )
                }
                className="mt-1.5 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)]"
              >
                {statusOptions.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <button
                type="button"
                disabled={!validName}
                onClick={() =>
                  scheduleConfigUpdate(
                    { ...config, failure_rate: 0, latency_ms: 0 },
                    true,
                  )
                }
                className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-1 text-[11px] font-medium text-[var(--hr-text)] hover:border-[var(--hr-border-strong)]"
              >
                Healthy (0%)
              </button>
              <button
                type="button"
                disabled={!validName}
                onClick={() =>
                  scheduleConfigUpdate(
                    { ...config, failure_rate: 0.5, fail_status: 503, latency_ms: 200 },
                    true,
                  )
                }
                className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-1 text-[11px] font-medium text-[var(--hr-text)] hover:border-[var(--hr-border-strong)]"
              >
                Flaky (50% 503)
              </button>
              <button
                type="button"
                disabled={!validName}
                onClick={() =>
                  scheduleConfigUpdate(
                    { ...config, failure_rate: 1, fail_status: 503, latency_ms: 0 },
                    true,
                  )
                }
                className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
              >
                Always fail (100% 503)
              </button>
              <button
                type="button"
                disabled={!validName}
                onClick={() =>
                  scheduleConfigUpdate(
                    { ...config, failure_rate: 0, latency_ms: 6000 },
                    true,
                  )
                }
                className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-500/20 dark:text-amber-300"
              >
                Slow (6000 ms)
              </button>
            </div>

            <div className="space-y-2 border-t border-[var(--hr-border)] pt-2.5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="lab-signing-secret"
                    className="inline-flex items-center gap-1 text-xs font-medium text-[var(--hr-text)]"
                  >
                    <KeyRound className="h-3.5 w-3.5 text-[var(--hr-accent-text)]" aria-hidden="true" />
                    <span>
                      signing_secret (<code className="font-mono">whsec_…</code>)
                    </span>
                  </label>
                  {receiverUrl && (sessionSecretsByUrl[receiverUrl] || (createdSecret?.url === receiverUrl ? createdSecret.secret : null)) && (
                    <button
                      type="button"
                      onClick={() => {
                        const secret =
                          sessionSecretsByUrl[receiverUrl] ?? createdSecret?.secret ?? null;
                        if (secret) {
                          scheduleConfigUpdate(
                            { ...config, signing_secret: secret },
                            true,
                          );
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded border border-[var(--hr-accent)]/40 bg-[var(--hr-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--hr-accent-text)] hover:opacity-90"
                    >
                      Use this endpoint&apos;s secret
                    </button>
                  )}
                </div>
                <div className="mt-1.5 flex gap-1.5">
                  <input
                    id="lab-signing-secret"
                    type="text"
                    disabled={!validName}
                    value={config.signing_secret ?? ''}
                    onChange={(e) =>
                      setConfig((prev) => ({
                        ...prev,
                        signing_secret: e.target.value ? e.target.value : null,
                      }))
                    }
                    placeholder="Optional whsec_... to verify webhook-signature"
                    className="min-w-0 flex-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)]"
                  />
                  {config.signing_secret && (
                    <button
                      type="button"
                      onClick={() =>
                        scheduleConfigUpdate({ ...config, signing_secret: null }, true)
                      }
                      className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-1 text-[11px] text-[var(--hr-text-muted)] hover:text-[var(--hr-text)]"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>

              <label
                htmlFor="lab-reject-invalid"
                className="flex cursor-pointer items-center gap-2 text-xs text-[var(--hr-text)]"
              >
                <input
                  id="lab-reject-invalid"
                  type="checkbox"
                  disabled={!validName}
                  checked={config.reject_invalid}
                  onChange={(e) =>
                    scheduleConfigUpdate(
                      { ...config, reject_invalid: e.target.checked },
                      true,
                    )
                  }
                  className="h-3.5 w-3.5 rounded border-[var(--hr-border)]"
                />
                <span>Reject invalid signatures with HTTP 401 (reject_invalid)</span>
              </label>
            </div>

            {configError && (
              <p role="alert" className="text-[11px] text-rose-600 dark:text-rose-300">
                {configError}
              </p>
            )}

            <div className="flex justify-end border-t border-[var(--hr-border)] pt-2.5">
              <button
                type="button"
                disabled={!validName || configState === 'saving'}
                onClick={() => validName && void applyConfigToReceiver(validName, config)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hr-border-strong)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-semibold text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)] disabled:opacity-50"
              >
                Apply config
              </button>
            </div>
          </div>

          <div className="space-y-2.5 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--hr-text)]">
                HookRelay Endpoint Registration
              </span>
              {matchingEndpoints.length > 0 && (
                <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  Registered ({matchingEndpoints.length})
                </span>
              )}
            </div>
            <p className="text-[11px] text-[var(--hr-text-subtle)]">
              Posts to <span className="font-mono">/v1/endpoints</span> with{' '}
              <span className="font-mono">{receiverUrl ?? `${RECEIVER_BASE_URL}/r/{name}`}</span>{' '}
              and a 5000 ms timeout.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!validName || creatingEndpoint}
                onClick={() => void handleCreateEndpoint()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-slate-950"
              >
                {creatingEndpoint ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                Create endpoint for this receiver
              </button>
              <button
                type="button"
                onClick={onOpenSendEvent}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)]"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                Send Event
              </button>
            </div>
          </div>
        </section>

        <section
          aria-label="Received requests log"
          className="flex flex-col rounded-xl border border-[var(--hr-border)] bg-[var(--hr-panel)] p-4 xl:col-span-7"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hr-border)] pb-3">
            <div>
              <h2 className="text-sm font-semibold text-[var(--hr-text)]">
                Live Received Requests ({receivedCount})
              </h2>
              <p className="font-mono text-[11px] text-[var(--hr-text-subtle)]">
                GET {RECEIVER_BASE_URL}/r/{validName ?? '{name}'}/received
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                role="switch"
                aria-checked={autoPoll}
                onClick={() => setAutoPoll((prev) => !prev)}
                className={
                  autoPoll
                    ? 'inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300'
                    : 'inline-flex items-center gap-1.5 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text-muted)]'
                }
              >
                <span
                  className={
                    autoPoll
                      ? 'h-2 w-2 animate-pulse rounded-full bg-emerald-500'
                      : 'h-2 w-2 rounded-full bg-slate-400'
                  }
                />
                {autoPoll ? 'Live 1.5s' : 'Paused'}
              </button>

              <button
                type="button"
                disabled={!validName}
                onClick={() => validName && void fetchReceiverSnapshot(validName, false)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)] disabled:opacity-50"
              >
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
                Refresh
              </button>

              <button
                type="button"
                disabled={!validName || clearingLog || received.length === 0}
                onClick={() => void handleClearReceived()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text-muted)] hover:text-[var(--hr-text)] disabled:opacity-45"
              >
                <Trash2 className="h-3 w-3" aria-hidden="true" />
                Clear log
              </button>
            </div>
          </div>

          <div className="mt-3 flex-1 space-y-2.5">
            {loadingReceived && received.length === 0 ? (
              <div className="space-y-2" aria-label="Loading receiver requests">
                {[1, 2, 3].map((row) => (
                  <div
                    key={row}
                    className="h-20 animate-pulse rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)]"
                  />
                ))}
              </div>
            ) : received.length === 0 ? (
              <div className="flex min-h-56 flex-col items-center justify-center rounded-lg border border-dashed border-[var(--hr-border)] bg-[var(--hr-panel-muted)]/50 px-6 py-10 text-center">
                <Inbox className="h-6 w-6 text-[var(--hr-text-subtle)]" aria-hidden="true" />
                <p className="mt-2.5 text-sm font-medium text-[var(--hr-text)]">
                  No requests received on /r/{validName ?? '{name}'} yet
                </p>
                <p className="mt-1 max-w-sm text-xs text-[var(--hr-text-subtle)]">
                  Register this receiver as an endpoint, then send an event from the
                  console to watch live delivery attempts arrive here.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-[var(--hr-border)]">
                <table
                  aria-label="Received requests log"
                  className="w-full min-w-[38rem] border-collapse text-left text-xs"
                >
                  <thead>
                    <tr className="border-b border-[var(--hr-border)] bg-[var(--hr-panel-muted)] text-[11px] font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
                      <th scope="col" className="px-3 py-2">
                        Status
                      </th>
                      <th scope="col" className="px-3 py-2">
                        signature_valid
                      </th>
                      <th scope="col" className="px-3 py-2">
                        Attempt / ID
                      </th>
                      <th scope="col" className="px-3 py-2">
                        Received
                      </th>
                      <th scope="col" className="px-3 py-2">
                        Payload &amp; Headers
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--hr-border)] bg-[var(--hr-panel)]">
                    {received.map((entry, idx) => {
                      const isOk = entry.responded_with >= 200 && entry.responded_with < 300;
                      const attemptHdr = entry.headers['hookrelay-attempt'];
                      const deliveryHdr = entry.headers['hookrelay-delivery-id'];
                      const webhookIdHdr = entry.headers['webhook-id'];
                      return (
                        <tr key={`${entry.received_at}-${idx}`} className="align-top">
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <span
                              className={
                                isOk
                                  ? 'inline-flex rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-emerald-700 dark:text-emerald-300'
                                  : 'inline-flex rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-rose-700 dark:text-rose-300'
                              }
                            >
                              HTTP {entry.responded_with}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5">
                            {entry.signature_valid === true ? (
                              <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                                true (valid)
                              </span>
                            ) : entry.signature_valid === false ? (
                              <span className="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-rose-700 dark:text-rose-300">
                                <ShieldBan className="h-3 w-3" aria-hidden="true" />
                                false (invalid)
                              </span>
                            ) : (
                              <span className="inline-flex items-center rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                                null
                              </span>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-[var(--hr-text-muted)]">
                            <div className="space-y-0.5">
                              {attemptHdr ? (
                                <span className="inline-block rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-0.5 tabular-nums text-[var(--hr-text)]">
                                  attempt #{attemptHdr}
                                </span>
                              ) : (
                                <span>—</span>
                              )}
                              {webhookIdHdr && (
                                <div title={webhookIdHdr} className="text-[10px] text-[var(--hr-text-subtle)]">
                                  {webhookIdHdr.slice(0, 14)}…
                                </div>
                              )}
                              {deliveryHdr && (
                                <div title={deliveryHdr} className="text-[10px] text-[var(--hr-text-subtle)]">
                                  del: {deliveryHdr.slice(0, 8)}
                                </div>
                              )}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-[var(--hr-text-subtle)]">
                            <time dateTime={entry.received_at} title={entry.received_at}>
                              {formatTimestamp(entry.received_at)}
                            </time>
                          </td>
                          <td className="min-w-56 px-3 py-2.5">
                            <pre className="max-h-32 overflow-auto rounded border border-[var(--hr-border)] bg-[var(--hr-code-bg)] p-2 font-mono text-[11px] whitespace-pre-wrap break-all text-[var(--hr-text)]">
                              {formatBodyPreview(entry.body)}
                            </pre>
                            <details className="mt-1.5 text-[11px] text-[var(--hr-text-subtle)]">
                              <summary className="cursor-pointer font-medium hover:text-[var(--hr-text)]">
                                Headers ({Object.keys(entry.headers).length})
                              </summary>
                              <pre className="mt-1 max-h-32 overflow-auto rounded border border-[var(--hr-border)] bg-[var(--hr-code-bg)] p-2 font-mono text-[10px] whitespace-pre-wrap break-all text-[var(--hr-text-muted)]">
                                {JSON.stringify(entry.headers, null, 2)}
                              </pre>
                            </details>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
