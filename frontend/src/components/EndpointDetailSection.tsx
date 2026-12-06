import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Code2,
  Copy,
  KeyRound,
  Loader2,
  PauseCircle,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type { CircuitState, Endpoint } from '../api/types';
import { formatCountdown, formatIso } from '../utils/format';
import { RotateSecretDialog } from './RotateSecretDialog';

type SnippetLang = 'node' | 'python' | 'go';

const SNIPPET_ORDER: SnippetLang[] = ['node', 'python', 'go'];

const VERIFY_SNIPPETS: Record<SnippetLang, { label: string; install: string; code: string }> = {
  node: {
    label: 'Node.js',
    install: 'npm install standardwebhooks',
    code: `import { Webhook } from "standardwebhooks";

// Pass your endpoint's whsec_... secret from HookRelay
const wh = new Webhook(process.env.WEBHOOK_SECRET);

// rawBody must be the exact raw request body string or Buffer (not parsed JSON)
const payload = wh.verify(rawBody, {
  "webhook-id": req.headers["webhook-id"],
  "webhook-timestamp": req.headers["webhook-timestamp"],
  "webhook-signature": req.headers["webhook-signature"],
});`,
  },
  python: {
    label: 'Python',
    install: 'pip install standardwebhooks',
    code: `import os
from standardwebhooks.webhooks import Webhook

# Pass your endpoint's whsec_... secret from HookRelay
wh = Webhook(os.environ["WEBHOOK_SECRET"])

# raw_body must be the exact raw bytes or str from the HTTP request
payload = wh.verify(raw_body, {
    "webhook-id": request.headers["webhook-id"],
    "webhook-timestamp": request.headers["webhook-timestamp"],
    "webhook-signature": request.headers["webhook-signature"],
})`,
  },
  go: {
    label: 'Go',
    install: 'go get github.com/standard-webhooks/standard-webhooks/libraries/go',
    code: `package main

import (
\t"io"
\t"net/http"
\t"os"

\tstandardwebhooks "github.com/standard-webhooks/standard-webhooks/libraries/go"
)

func handleWebhook(w http.ResponseWriter, r *http.Request) {
\twh, err := standardwebhooks.NewWebhook(os.Getenv("WEBHOOK_SECRET"))
\tif err != nil {
\t\thttp.Error(w, err.Error(), http.StatusInternalServerError)
\t\treturn
\t}
\tpayload, err := io.ReadAll(r.Body)
\tif err != nil {
\t\thttp.Error(w, err.Error(), http.StatusBadRequest)
\t\treturn
\t}
\tif err := wh.Verify(payload, r.Header); err != nil {
\t\thttp.Error(w, err.Error(), http.StatusUnauthorized)
\t\treturn
\t}
\tw.WriteHeader(http.StatusOK)
}`,
  },
};

export function CircuitStateBadge({
  state,
  openUntil = null,
  nowMs,
}: {
  state: CircuitState;
  openUntil?: string | null;
  nowMs?: number;
}) {
  const [internalNowMs, setInternalNowMs] = useState<number>(() => Date.now());
  const shouldTickInternally = state === 'open' && Boolean(openUntil) && nowMs === undefined;

  useEffect(() => {
    if (!shouldTickInternally) return;
    const syncId = window.setTimeout(() => setInternalNowMs(Date.now()), 0);
    const intervalId = window.setInterval(() => {
      setInternalNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearTimeout(syncId);
      window.clearInterval(intervalId);
    };
  }, [shouldTickInternally, openUntil]);

  const effectiveNowMs = nowMs ?? internalNowMs;

  switch (state) {
    case 'closed':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
          <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
          closed
        </span>
      );
    case 'half_open':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
          half_open
        </span>
      );
    case 'open':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-xs font-medium text-rose-700 dark:text-rose-300">
          <PauseCircle className="h-3.5 w-3.5" aria-hidden="true" />
          <span>open</span>
          {openUntil && (
            <span className="font-mono text-[11px] tabular-nums opacity-90">
              · {formatCountdown(openUntil, effectiveNowMs)}
            </span>
          )}
        </span>
      );
  }
}

interface EndpointDetailSectionProps {
  endpoint: Endpoint;
  onEndpointUpdated: (updated: Endpoint) => void;
  onNotify: (variant: 'success' | 'info' | 'warning' | 'error', title: string, message?: string) => void;
}

export function EndpointDetailSection({
  endpoint,
  onEndpointUpdated,
  onNotify,
}: EndpointDetailSectionProps) {
  const snippetBaseId = useId();
  const tabRefs = useRef<Record<SnippetLang, HTMLButtonElement | null>>({
    node: null,
    python: null,
    go: null,
  });
  const copyTimerRef = useRef<number | null>(null);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [resettingCircuit, setResettingCircuit] = useState<boolean>(false);
  const [rotateDialogOpen, setRotateDialogOpen] = useState<boolean>(false);

  const [snippetLang, setSnippetLang] = useState<SnippetLang>('node');
  const [copiedSnippet, setCopiedSnippet] = useState<boolean>(false);
  const [copySnippetError, setCopySnippetError] = useState<string | null>(null);

  const hasOpenCountdown = Boolean(endpoint.circuit.open_until);

  useEffect(() => {
    if (!hasOpenCountdown) return;
    const syncId = window.setTimeout(() => setNowMs(Date.now()), 0);
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearTimeout(syncId);
      window.clearInterval(intervalId);
    };
  }, [hasOpenCountdown, endpoint.circuit.open_until]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleResetCircuit = async () => {
    if (resettingCircuit) return;
    setResettingCircuit(true);
    try {
      const updated = await apiClient.resetEndpointCircuit(endpoint.id);
      onEndpointUpdated(updated);
      onNotify(
        'success',
        'Circuit breaker reset',
        `${updated.url.replace(/^https?:\/\//, '')} returned to closed/active.`,
      );
    } catch (err: unknown) {
      onNotify(
        'error',
        'Failed to reset circuit',
        err instanceof Error ? err.message : 'Unexpected error',
      );
    } finally {
      setResettingCircuit(false);
    }
  };

  const handleCopySnippet = async () => {
    const snippet = VERIFY_SNIPPETS[snippetLang];
    setCopySnippetError(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(snippet.code);
      setCopiedSnippet(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      setCopySnippetError('Clipboard unavailable; select the snippet text and copy manually.');
      onNotify('warning', 'Clipboard unavailable', 'Copy the snippet text manually.');
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentLang: SnippetLang) => {
    const idx = SNIPPET_ORDER.indexOf(currentLang);
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIdx = (idx + 1) % SNIPPET_ORDER.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + SNIPPET_ORDER.length) % SNIPPET_ORDER.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = SNIPPET_ORDER.length - 1;
    }
    if (nextIdx === null) return;
    event.preventDefault();
    const nextLang = SNIPPET_ORDER[nextIdx];
    setSnippetLang(nextLang);
    setCopiedSnippet(false);
    setCopySnippetError(null);
    tabRefs.current[nextLang]?.focus();
  };

  const activeSnippet = VERIFY_SNIPPETS[snippetLang];
  const isCircuitClean =
    endpoint.circuit.state === 'closed' && endpoint.circuit.consecutive_failures === 0;
  const activeTabId = `${snippetBaseId}-tab-${snippetLang}`;
  const tabPanelId = `${snippetBaseId}-panel`;

  return (
    <div className="space-y-4">
      {/* Circuit Breaker Card */}
      <section
        aria-label="Circuit breaker"
        className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity className="h-3.5 w-3.5 text-[var(--hr-accent-text)]" aria-hidden="true" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
              Circuit Breaker
            </h3>
          </div>
          <CircuitStateBadge
            state={endpoint.circuit.state}
            openUntil={endpoint.circuit.open_until}
            nowMs={nowMs}
          />
        </div>

        <dl className="mt-3 grid grid-cols-2 gap-2.5 text-xs">
          <div>
            <dt className="text-[var(--hr-text-subtle)]">Consecutive failures</dt>
            <dd className="mt-0.5 font-mono font-semibold tabular-nums text-[var(--hr-text)]">
              {endpoint.circuit.consecutive_failures}
            </dd>
          </div>
          <div>
            <dt className="text-[var(--hr-text-subtle)]">Probe window</dt>
            <dd className="mt-0.5 font-mono font-medium tabular-nums text-[var(--hr-text)]">
              {endpoint.circuit.open_until
                ? formatCountdown(endpoint.circuit.open_until, nowMs)
                : endpoint.circuit.state === 'half_open'
                  ? 'Probe active'
                  : 'Closed'}
            </dd>
          </div>
          {endpoint.circuit.open_until && (
            <div className="col-span-2">
              <dt className="text-[var(--hr-text-subtle)]">Open until</dt>
              <dd className="mt-0.5 font-mono text-[11px] text-[var(--hr-text-muted)]">
                {formatIso(endpoint.circuit.open_until)}
              </dd>
            </div>
          )}
        </dl>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hr-border)] pt-2.5">
          <span className="text-[11px] text-[var(--hr-text-subtle)]">
            {endpoint.circuit.state === 'open'
              ? 'Paused: deliveries are held without consuming attempts.'
              : endpoint.circuit.state === 'half_open'
                ? 'Degraded: single recovery probe in flight.'
                : 'Active: circuit healthy; delivering normally.'}
          </span>
          <button
            type="button"
            onClick={() => void handleResetCircuit()}
            disabled={resettingCircuit || isCircuitClean}
            aria-busy={resettingCircuit}
            title={
              isCircuitClean
                ? 'Circuit is already closed with 0 failures'
                : 'Reset circuit breaker to closed/active immediately'
            }
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text)] transition-colors hover:bg-[var(--hr-panel-muted)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {resettingCircuit ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
            )}
            Reset Circuit
          </button>
        </div>
      </section>

      {/* Secret Rotation Section */}
      <section
        aria-label="Signing secret rotation"
        className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="h-3.5 w-3.5 text-[var(--hr-accent-text)]" aria-hidden="true" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
              Standard Webhooks Secret
            </h3>
          </div>
          <button
            type="button"
            onClick={() => setRotateDialogOpen(true)}
            className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-bg)]"
          >
            Rotate Secret
          </button>
        </div>

        <p className="mt-1.5 text-xs text-[var(--hr-text-subtle)]">
          Requests carry <code className="font-mono">webhook-id</code>,{' '}
          <code className="font-mono">webhook-timestamp</code>, and{' '}
          <code className="font-mono">webhook-signature</code> (
          <code className="font-mono">v1,&lt;hmac&gt;</code>).
        </p>
      </section>

      {/* Verify Snippets */}
      <section
        aria-label="Verification snippets"
        className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Code2 className="h-3.5 w-3.5 text-[var(--hr-accent-text)]" aria-hidden="true" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
              Verify Snippet
            </h3>
          </div>
          <div
            role="tablist"
            aria-label="Snippet language"
            className="inline-flex rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] p-0.5 text-[11px]"
          >
            {SNIPPET_ORDER.map((lang) => {
              const isSelected = snippetLang === lang;
              return (
                <button
                  key={lang}
                  ref={(el) => {
                    tabRefs.current[lang] = el;
                  }}
                  id={`${snippetBaseId}-tab-${lang}`}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  aria-controls={tabPanelId}
                  tabIndex={isSelected ? 0 : -1}
                  onKeyDown={(e) => handleTabKeyDown(e, lang)}
                  onClick={() => {
                    setSnippetLang(lang);
                    setCopiedSnippet(false);
                    setCopySnippetError(null);
                  }}
                  className={
                    isSelected
                      ? 'rounded bg-[var(--hr-accent-soft)] px-2 py-0.5 font-medium text-[var(--hr-accent-text)]'
                      : 'rounded px-2 py-0.5 font-medium text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]'
                  }
                >
                  {VERIFY_SNIPPETS[lang].label}
                </button>
              );
            })}
          </div>
        </div>

        <div id={tabPanelId} role="tabpanel" aria-labelledby={activeTabId}>
          <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-[var(--hr-text-subtle)]">
            <code className="truncate font-mono">{activeSnippet.install}</code>
            <button
              type="button"
              onClick={() => void handleCopySnippet()}
              aria-label={`Copy ${activeSnippet.label} verification snippet`}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--hr-text)] hover:bg-[var(--hr-bg)]"
            >
              {copiedSnippet ? (
                <>
                  <Check className="h-3 w-3 text-emerald-500" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" aria-hidden="true" />
                  Copy
                </>
              )}
            </button>
          </div>

          <pre
            tabIndex={0}
            aria-label={`${activeSnippet.label} verification code`}
            className="mt-2 max-h-56 overflow-auto rounded-md border border-[var(--hr-border)] bg-[var(--hr-code-bg)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--hr-text)]"
          >
            {activeSnippet.code}
          </pre>
          <div aria-live="polite" className="mt-1 min-h-4 text-[11px]">
            {copySnippetError ? (
              <span className="text-rose-600 dark:text-rose-300">{copySnippetError}</span>
            ) : copiedSnippet ? (
              <span className="text-emerald-700 dark:text-emerald-300">
                {activeSnippet.label} verification snippet copied.
              </span>
            ) : null}
          </div>
        </div>
      </section>

      <RotateSecretDialog
        open={rotateDialogOpen}
        endpointId={endpoint.id}
        endpointUrl={endpoint.url}
        onClose={() => setRotateDialogOpen(false)}
        onRotated={(overlapSecs) => {
          onNotify(
            'success',
            'Signing secret rotated',
            overlapSecs === 0
              ? 'Previous secret expired immediately.'
              : `Both secrets remain valid for ${overlapSecs}s.`,
          );
        }}
      />
    </div>
  );
}
