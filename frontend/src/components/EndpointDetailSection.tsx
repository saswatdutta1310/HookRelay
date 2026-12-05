import { useEffect, useState } from 'react';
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
import { OneTimeSecretCard } from './OneTimeSecretCard';

type SnippetLang = 'node' | 'python' | 'go';

const VERIFY_SNIPPETS: Record<SnippetLang, { label: string; install: string; code: string }> = {
  node: {
    label: 'Node.js',
    install: 'npm install standardwebhooks',
    code: `import { Webhook } from "standardwebhooks";

// Pass your endpoint's whsec_... secret from HookRelay
const wh = new Webhook(process.env.WEBHOOK_SECRET);

// rawBody must be the exact raw request body string/Buffer (not re-serialized JSON)
const payload = wh.verify(rawBody, {
  "webhook-id": req.headers["webhook-id"],
  "webhook-timestamp": req.headers["webhook-timestamp"],
  "webhook-signature": req.headers["webhook-signature"],
});`,
  },
  python: {
    label: 'Python',
    install: 'pip install standardwebhooks',
    code: `from standardwebhooks.webhooks import Webhook

# Pass your endpoint's whsec_... secret from HookRelay
wh = Webhook(WEBHOOK_SECRET)

# raw_body must be the exact raw bytes/str from the HTTP request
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

\tstandardwebhooks "github.com/standard-webhooks/standard-webhooks/libraries/go"
)

func handleWebhook(w http.ResponseWriter, r *http.Request) {
\twh, err := standardwebhooks.NewWebhook(webhookSecret)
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

export function CircuitStateBadge({ state }: { state: CircuitState }) {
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
          open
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
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [resettingCircuit, setResettingCircuit] = useState<boolean>(false);

  const [rotateOpen, setRotateOpen] = useState<boolean>(false);
  const [overlapInput, setOverlapInput] = useState<string>('86400');
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [rotating, setRotating] = useState<boolean>(false);
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);

  const [snippetLang, setSnippetLang] = useState<SnippetLang>('node');
  const [copiedSnippet, setCopiedSnippet] = useState<boolean>(false);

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

  const handleRotateSecret = async () => {
    if (rotating) return;
    const parsed = Number.parseInt(overlapInput.trim(), 10);
    if (
      !/^\d+$/.test(overlapInput.trim()) ||
      Number.isNaN(parsed) ||
      parsed < 0 ||
      parsed > 604800
    ) {
      setRotateError('Overlap seconds must be an integer between 0 and 604800 (7 days).');
      return;
    }

    setRotateError(null);
    setRotating(true);
    try {
      const res = await apiClient.rotateEndpointSecret(endpoint.id, parsed);
      setRotatedSecret(res.secret);
      setRotateOpen(false);
      onNotify(
        'success',
        'Signing secret rotated',
        parsed === 0
          ? 'Previous secret expired immediately.'
          : `Both secrets remain valid for ${parsed}s.`,
      );
    } catch (err: unknown) {
      setRotateError(err instanceof Error ? err.message : 'Failed to rotate secret.');
    } finally {
      setRotating(false);
    }
  };

  const handleCopySnippet = async () => {
    const snippet = VERIFY_SNIPPETS[snippetLang];
    try {
      await navigator.clipboard.writeText(snippet.code);
      setCopiedSnippet(true);
      window.setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      onNotify('warning', 'Clipboard unavailable', 'Copy the snippet text manually.');
    }
  };

  const activeSnippet = VERIFY_SNIPPETS[snippetLang];

  return (
    <div className="space-y-4">
      {rotatedSecret && (
        <OneTimeSecretCard
          secret={rotatedSecret}
          endpointUrl={endpoint.url}
          onDismiss={() => setRotatedSecret(null)}
        />
      )}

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
          <CircuitStateBadge state={endpoint.circuit.state} />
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
              ? 'Deliveries are held without consuming attempts.'
              : endpoint.circuit.state === 'half_open'
                ? 'Single recovery probe in flight.'
                : 'Circuit healthy; delivering normally.'}
          </span>
          <button
            type="button"
            onClick={() => void handleResetCircuit()}
            disabled={
              resettingCircuit ||
              (endpoint.circuit.state === 'closed' &&
                endpoint.circuit.consecutive_failures === 0)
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
            onClick={() => {
              setRotateOpen((prev) => !prev);
              setRotateError(null);
            }}
            className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-bg)]"
          >
            {rotateOpen ? 'Cancel' : 'Rotate Secret'}
          </button>
        </div>

        <p className="mt-1.5 text-xs text-[var(--hr-text-subtle)]">
          Requests carry <code className="font-mono">webhook-id</code>,{' '}
          <code className="font-mono">webhook-timestamp</code>, and{' '}
          <code className="font-mono">webhook-signature</code> (<code className="font-mono">v1,&lt;hmac&gt;</code>).
        </p>

        {rotateOpen && (
          <div className="mt-3 space-y-2.5 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel)] p-3">
            <div>
              <label
                htmlFor="rotate-overlap-secs"
                className="block text-xs font-medium text-[var(--hr-text)]"
              >
                Overlap window (seconds)
              </label>
              <input
                id="rotate-overlap-secs"
                type="number"
                min={0}
                max={604800}
                value={overlapInput}
                onChange={(e) => setOverlapInput(e.target.value)}
                className="mt-1 w-full rounded-md border border-[var(--hr-border)] bg-[var(--hr-bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)]"
              />
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {[
                  { label: '0s (immediate)', val: '0' },
                  { label: '1h (3600s)', val: '3600' },
                  { label: '24h (86400s)', val: '86400' },
                ].map((preset) => (
                  <button
                    key={preset.val}
                    type="button"
                    onClick={() => setOverlapInput(preset.val)}
                    className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-0.5 font-mono text-[10px] text-[var(--hr-text-muted)] hover:text-[var(--hr-text)]"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              {rotateError && (
                <p role="alert" className="mt-1.5 text-xs text-rose-600 dark:text-rose-300">
                  {rotateError}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => void handleRotateSecret()}
                disabled={rotating}
                className="inline-flex items-center gap-1.5 rounded-md bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 dark:text-slate-950"
              >
                {rotating && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Confirm Rotation
              </button>
            </div>
          </div>
        )}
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
            {(['node', 'python', 'go'] as SnippetLang[]).map((lang) => (
              <button
                key={lang}
                type="button"
                role="tab"
                aria-selected={snippetLang === lang}
                onClick={() => {
                  setSnippetLang(lang);
                  setCopiedSnippet(false);
                }}
                className={
                  snippetLang === lang
                    ? 'rounded px-2 py-0.5 font-medium bg-[var(--hr-accent-soft)] text-[var(--hr-accent-text)]'
                    : 'rounded px-2 py-0.5 font-medium text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]'
                }
              >
                {VERIFY_SNIPPETS[lang].label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-[var(--hr-text-subtle)]">
          <code className="font-mono">{activeSnippet.install}</code>
          <button
            type="button"
            onClick={() => void handleCopySnippet()}
            className="inline-flex items-center gap-1 rounded border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--hr-text)] hover:bg-[var(--hr-bg)]"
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

        <pre className="mt-2 max-h-56 overflow-auto rounded-md border border-[var(--hr-border)] bg-[var(--hr-code-bg)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--hr-text)]">
          {activeSnippet.code}
        </pre>
        <span className="sr-only" aria-live="polite">
          {copiedSnippet ? `${activeSnippet.label} verification snippet copied` : ''}
        </span>
      </section>
    </div>
  );
}
