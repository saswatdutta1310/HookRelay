import { useEffect, useState } from 'react';
import {
  Activity,
  Clock,
  List,
  Loader2,
  PauseCircle,
  RotateCcw,
  ShieldBan,
  Skull,
  Timer,
} from 'lucide-react';
import {
  ERROR_CLASS_EXPLANATIONS,
  type Attempt,
  type Delivery,
  type Endpoint,
  type ErrorClass,
} from '../api/types';
import {
  formatCountdown,
  formatDurationSecs,
  formatTimestamp,
} from '../utils/format';

interface ErrorVisualStyle {
  barClass: string;
  pillClass: string;
  plainLabel: string;
}

const ERROR_CLASS_STYLES: Record<ErrorClass, ErrorVisualStyle> = {
  none: {
    barClass: 'bg-emerald-500',
    pillClass: 'text-emerald-700 dark:text-emerald-300',
    plainLabel: 'Delivered',
  },
  http_4xx: {
    barClass: 'bg-orange-500',
    pillClass: 'text-orange-700 dark:text-orange-300',
    plainLabel: 'Client error (4xx)',
  },
  http_5xx: {
    barClass: 'bg-rose-500',
    pillClass: 'text-rose-700 dark:text-rose-300',
    plainLabel: 'Server error (5xx)',
  },
  timeout: {
    barClass: 'bg-violet-500',
    pillClass: 'text-violet-700 dark:text-violet-300',
    plainLabel: 'Timed out',
  },
  dns: {
    barClass: 'bg-amber-500',
    pillClass: 'text-amber-700 dark:text-amber-300',
    plainLabel: 'DNS lookup failed',
  },
  connect: {
    barClass: 'bg-pink-500',
    pillClass: 'text-pink-700 dark:text-pink-300',
    plainLabel: 'Connection refused',
  },
  tls: {
    barClass: 'bg-fuchsia-500',
    pillClass: 'text-fuchsia-700 dark:text-fuchsia-300',
    plainLabel: 'TLS handshake failed',
  },
  blocked: {
    barClass: 'bg-fuchsia-600',
    pillClass: 'text-fuchsia-700 dark:text-fuchsia-300',
    plainLabel: 'Blocked by SSRF policy',
  },
  other: {
    barClass: 'bg-slate-500',
    pillClass: 'text-slate-700 dark:text-slate-300',
    plainLabel: 'Unexpected error',
  },
};

function formatGapMs(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped > 0 && clamped < 1000) {
    return `${Math.round(clamped)} ms`;
  }
  return formatDurationSecs(Math.round(clamped / 1000));
}

function computeBackoffGap(
  attempt: Attempt,
  nextAttempt?: Attempt,
): { label: string; scheduledAt: string | null } | null {
  const scheduledAt = attempt.next_retry_at;
  const startedMs = Date.parse(attempt.started_at);

  if (scheduledAt) {
    const retryMs = Date.parse(scheduledAt);
    if (!Number.isNaN(retryMs) && !Number.isNaN(startedMs)) {
      const fromFinish = retryMs - (startedMs + attempt.duration_ms);
      const waitMs = fromFinish >= 0 ? fromFinish : Math.max(0, retryMs - startedMs);
      return { label: formatGapMs(waitMs), scheduledAt };
    }
  }

  if (nextAttempt) {
    const nextStartedMs = Date.parse(nextAttempt.started_at);
    if (!Number.isNaN(nextStartedMs) && !Number.isNaN(startedMs)) {
      const fromFinish = nextStartedMs - (startedMs + attempt.duration_ms);
      const waitMs =
        fromFinish >= 0 ? fromFinish : Math.max(0, nextStartedMs - startedMs);
      return { label: formatGapMs(waitMs), scheduledAt: nextAttempt.started_at };
    }
  }

  return null;
}

interface DeliveryTimelineWaterfallProps {
  delivery: Delivery;
  attempts: Attempt[];
  endpoint?: Endpoint;
  loading: boolean;
  replayingId: string | null;
  selectedAttemptId?: string | null;
  onSelectAttempt?: (attemptId: string) => void;
  onReplayDelivery: (deliveryId: string) => void;
}

export function DeliveryTimelineWaterfall({
  delivery,
  attempts,
  endpoint,
  loading,
  replayingId,
  selectedAttemptId = null,
  onSelectAttempt,
  onReplayDelivery,
}: DeliveryTimelineWaterfallProps) {
  const [viewMode, setViewMode] = useState<'waterfall' | 'text'>('waterfall');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const isHeldCircuitOpen =
    (delivery.state === 'pending' || delivery.state === 'retrying') &&
    endpoint?.circuit.state === 'open';
  const circuitOpenUntil = isHeldCircuitOpen ? (endpoint?.circuit.open_until ?? null) : null;

  const hasScheduledNext =
    !isHeldCircuitOpen &&
    (delivery.state === 'retrying' || delivery.state === 'pending') &&
    delivery.next_attempt_at !== null;

  useEffect(() => {
    if (!hasScheduledNext && !circuitOpenUntil) return;
    const syncId = window.setTimeout(() => setNowMs(Date.now()), 0);
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearTimeout(syncId);
      window.clearInterval(intervalId);
    };
  }, [hasScheduledNext, delivery.next_attempt_at, circuitOpenUntil]);

  const maxDurationMs = Math.max(
    1,
    ...attempts.map((attempt) => attempt.duration_ms),
  );
  const isReplaying = replayingId === delivery.id;

  const nextMarkerText =
    hasScheduledNext && delivery.next_attempt_at
      ? `next attempt ${formatCountdown(delivery.next_attempt_at, nowMs)}`
      : null;

  return (
    <section aria-label="Delivery timeline" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
          <Activity className="h-3.5 w-3.5" aria-hidden="true" />
          Timeline ({loading ? '…' : attempts.length})
        </h2>

        <div
          role="group"
          aria-label="Timeline view mode"
          className="inline-flex rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-0.5 text-[11px]"
        >
          <button
            type="button"
            aria-pressed={viewMode === 'waterfall'}
            onClick={() => setViewMode('waterfall')}
            className={
              viewMode === 'waterfall'
                ? 'inline-flex items-center gap-1 rounded-md bg-[var(--hr-panel)] px-2 py-0.5 font-medium text-[var(--hr-text)] shadow-2xs'
                : 'inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]'
            }
          >
            <Activity className="h-3 w-3" aria-hidden="true" />
            Waterfall
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'text'}
            onClick={() => setViewMode('text')}
            className={
              viewMode === 'text'
                ? 'inline-flex items-center gap-1 rounded-md bg-[var(--hr-panel)] px-2 py-0.5 font-medium text-[var(--hr-text)] shadow-2xs'
                : 'inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]'
            }
          >
            <List className="h-3 w-3" aria-hidden="true" />
            Text list
          </button>
        </div>
      </div>

      {loading ? (
        <div className="h-24 animate-pulse rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)]" />
      ) : (
        <>
          {viewMode === 'waterfall' && (
            <div className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3">
              {attempts.length === 0 && !hasScheduledNext && delivery.state !== 'dead' && (
                <p className="text-xs text-[var(--hr-text-subtle)]">
                  No delivery attempts recorded yet.
                </p>
              )}

              <div className="space-y-1.5">
                {attempts.map((attempt, index) => {
                  const style = ERROR_CLASS_STYLES[attempt.error_class];
                  const widthPct = Math.max(
                    6,
                    Math.min(100, Math.round((attempt.duration_ms / maxDurationMs) * 100)),
                  );
                  const nextAttempt = attempts[index + 1];
                  const backoff =
                    nextAttempt ||
                    (attempt.next_retry_at &&
                      (index < attempts.length - 1 || hasScheduledNext))
                      ? computeBackoffGap(attempt, nextAttempt)
                      : null;
                  const isSelected = selectedAttemptId === attempt.id;

                  return (
                    <div key={attempt.id}>
                      <button
                        type="button"
                        onClick={() => onSelectAttempt?.(attempt.id)}
                        aria-label={`Attempt ${attempt.attempt_no}, ${attempt.duration_ms} milliseconds, ${style.plainLabel}, ${ERROR_CLASS_EXPLANATIONS[attempt.error_class]}${attempt.http_status !== null ? `, HTTP ${attempt.http_status}` : ''}`}
                        className={
                          isSelected
                            ? 'w-full rounded-md border border-[var(--hr-accent)] bg-[var(--hr-panel)] p-2 text-left transition-colors'
                            : 'w-full rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] p-2 text-left transition-colors hover:border-[var(--hr-border-strong)]'
                        }
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="font-mono font-semibold tabular-nums text-[var(--hr-text)]">
                              #{attempt.attempt_no}
                            </span>
                            <span className={`font-medium ${style.pillClass}`}>
                              {style.plainLabel}
                            </span>
                            {attempt.http_status !== null && (
                              <span className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1 font-mono text-[10px] tabular-nums text-[var(--hr-text-muted)]">
                                HTTP {attempt.http_status}
                              </span>
                            )}
                          </div>
                          <span className="font-mono tabular-nums text-[var(--hr-text-subtle)]">
                            {attempt.duration_ms} ms
                          </span>
                        </div>

                        <div
                          aria-hidden="true"
                          className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-[var(--hr-panel-muted)]"
                        >
                          <div
                            className={`h-full rounded-full transition-all ${style.barClass}`}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>

                        <p className="mt-1 text-[11px] leading-snug text-[var(--hr-text-muted)]">
                          {ERROR_CLASS_EXPLANATIONS[attempt.error_class]}
                        </p>
                        {attempt.error_detail && (
                          <p className="mt-0.5 break-words font-mono text-[10px] text-fuchsia-700 dark:text-fuchsia-300">
                            {attempt.error_detail}
                          </p>
                        )}
                      </button>

                      {backoff && (
                        <div className="flex items-center gap-2 py-1 pl-3 text-[11px] text-[var(--hr-text-subtle)]">
                          <span
                            aria-hidden="true"
                            className="h-4 w-px border-l border-dashed border-[var(--hr-border-strong)]"
                          />
                          <Timer className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span
                            className="font-mono tabular-nums"
                            title={
                              backoff.scheduledAt
                                ? `Scheduled retry at ${backoff.scheduledAt}`
                                : undefined
                            }
                          >
                            Backoff gap: {backoff.label}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}

                {isHeldCircuitOpen && (
                  <div className="pt-1">
                    <div className="flex items-center gap-2 rounded-md border border-dashed border-amber-500/50 bg-amber-500/10 px-2.5 py-2 text-xs font-medium text-amber-800 dark:text-amber-200">
                      <PauseCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="tabular-nums">
                        {circuitOpenUntil
                          ? `held: circuit open until ${formatTimestamp(circuitOpenUntil)} (${formatCountdown(circuitOpenUntil, nowMs)}) — attempts paused without dropping or consuming budget`
                          : 'held: circuit open — attempts paused without dropping or consuming budget'}
                      </span>
                    </div>
                  </div>
                )}

              {nextMarkerText && delivery.next_attempt_at && (
                  <div className="pt-1">
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-amber-500/50 bg-amber-500/5 px-2.5 py-2 text-xs"
                      title={`Scheduled for ${delivery.next_attempt_at}`}
                    >
                      <div className="flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-200">
                        <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span className="font-mono tabular-nums">
                          {nextMarkerText}
                        </span>
                      </div>
                      <span className="font-mono text-[11px] text-amber-700/90 dark:text-amber-300/90">
                        #{delivery.attempt_count + 1} ·{' '}
                        <time dateTime={delivery.next_attempt_at}>
                          {formatTimestamp(delivery.next_attempt_at)}
                        </time>
                      </span>
                    </div>
                  </div>
                )}

                {delivery.state === 'delivering' && (
                  <div className="pt-1">
                    <div className="flex items-center gap-2 rounded-md border border-dashed border-sky-500/50 bg-sky-500/10 px-2.5 py-2 text-xs font-medium text-sky-800 dark:text-sky-200">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      <span>
                        Attempt #{delivery.attempt_count + 1} currently in flight…
                      </span>
                    </div>
                  </div>
                )}

                {delivery.state === 'blocked' && (
                  <div className="pt-1.5">
                    <div className="flex items-start gap-2 rounded-md border border-fuchsia-500/40 bg-fuchsia-500/10 px-3 py-2.5 text-xs">
                      <ShieldBan
                        className="mt-0.5 h-4 w-4 shrink-0 text-fuchsia-600 dark:text-fuchsia-300"
                        aria-hidden="true"
                      />
                      <div>
                        <p className="font-semibold text-fuchsia-900 dark:text-fuchsia-100">
                          blocked: not retried (SSRF egress policy)
                        </p>
                        <p className="mt-0.5 break-words font-mono text-[11px] text-fuchsia-800/90 dark:text-fuchsia-200/90">
                          {attempts[attempts.length - 1]?.error_detail ??
                            'Delivery blocked by SSRF guard; not retried or replayable.'}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

              {delivery.state === 'dead' && (
                  <div className="pt-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-xs">
                      <div className="flex items-start gap-2">
                        <Skull
                          className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-300"
                          aria-hidden="true"
                        />
                        <div>
                          <p className="font-semibold text-rose-900 dark:text-rose-100">
                            dead: attempts exhausted
                          </p>
                          <p className="mt-0.5 text-[11px] text-rose-800/90 dark:text-rose-200/90">
                            {delivery.attempt_count} of {delivery.max_attempts} attempts
                            failed.
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onReplayDelivery(delivery.id)}
                        disabled={isReplaying}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-2.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-slate-950"
                      >
                        {isReplaying ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        Replay
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <div
            className={
              viewMode === 'text'
                ? 'rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3 text-xs'
                : 'sr-only'
            }
          >
            <ol
              aria-label="Delivery timeline text alternative"
              className="list-decimal space-y-2 pl-4 text-[var(--hr-text)]"
            >
              {attempts.map((attempt, index) => {
                const style = ERROR_CLASS_STYLES[attempt.error_class];
                const nextAttempt = attempts[index + 1];
                const backoff =
                  nextAttempt ||
                  (attempt.next_retry_at &&
                    (index < attempts.length - 1 || hasScheduledNext))
                    ? computeBackoffGap(attempt, nextAttempt)
                    : null;

                return (
                  <li key={attempt.id} className="leading-relaxed">
                    <span>
                      Attempt #{attempt.attempt_no}: {attempt.duration_ms} ms,{' '}
                      {style.plainLabel} ({ERROR_CLASS_EXPLANATIONS[attempt.error_class]})
                      {attempt.http_status !== null
                        ? `, HTTP ${attempt.http_status}`
                        : ''}
                      , started {formatTimestamp(attempt.started_at)}.
                    </span>
                    {backoff && (
                      <span className="block text-[11px] text-[var(--hr-text-muted)]">
                        Backoff gap before next attempt: {backoff.label}.
                      </span>
                    )}
                  </li>
                );
              })}

              {isHeldCircuitOpen && (
                <li className="font-medium text-amber-800 dark:text-amber-200">
                  {circuitOpenUntil
                    ? `held: circuit open until ${formatTimestamp(circuitOpenUntil)} (${formatCountdown(circuitOpenUntil, nowMs)}) — endpoint circuit breaker is open; delivery queued safely.`
                    : 'held: circuit open (endpoint circuit breaker is open; delivery queued safely).'}
                </li>
              )}

              {nextMarkerText && delivery.next_attempt_at && (
                <li className="font-medium text-amber-800 dark:text-amber-200">
                  Scheduled attempt #{delivery.attempt_count + 1}: {nextMarkerText} (
                  {formatTimestamp(delivery.next_attempt_at)}).
                </li>
              )}

              {delivery.state === 'delivering' && (
                <li className="font-medium text-sky-800 dark:text-sky-200">
                  Attempt #{delivery.attempt_count + 1} currently in flight.
                </li>
              )}

              {delivery.state === 'blocked' && (
                <li className="font-semibold text-fuchsia-800 dark:text-fuchsia-200">
                  End state: blocked (not retried — SSRF egress policy)
                  {attempts[attempts.length - 1]?.error_detail
                    ? ` — ${attempts[attempts.length - 1]?.error_detail}`
                    : '.'}
                </li>
              )}

              {delivery.state === 'dead' && (
                <li className="font-semibold text-rose-800 dark:text-rose-200">
                  End state: dead: attempts exhausted ({delivery.attempt_count} of{' '}
                  {delivery.max_attempts} attempts failed).
                </li>
              )}
            </ol>

            {viewMode === 'text' && delivery.state === 'dead' && (
              <div className="mt-3 flex justify-end border-t border-[var(--hr-border)] pt-2.5">
                <button
                  type="button"
                  onClick={() => onReplayDelivery(delivery.id)}
                  disabled={isReplaying}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-slate-950"
                >
                  {isReplaying ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  Replay
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
