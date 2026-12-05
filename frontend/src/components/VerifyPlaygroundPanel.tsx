import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import {
  signStandardWebhook,
  verifyStandardWebhookPlayground,
  type VerifyPlaygroundResult,
} from '../utils/standardWebhooks';

const SAMPLE_SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const SAMPLE_BODY = '{"type":"order.created","data":{"order_id":"ord_123","amount":4200}}';

export function VerifyPlaygroundPanel() {
  const [secret, setSecret] = useState<string>(SAMPLE_SECRET);
  const [webhookId, setWebhookId] = useState<string>('evt_demo_playground_001');
  const [webhookTimestamp, setWebhookTimestamp] = useState<string>(() =>
    Math.floor(Date.now() / 1000).toString(),
  );
  const [webhookSignature, setWebhookSignature] = useState<string>('');
  const [rawBody, setRawBody] = useState<string>(SAMPLE_BODY);
  const [lastVerifiedBody, setLastVerifiedBody] = useState<string | null>(SAMPLE_BODY);
  const [result, setResult] = useState<VerifyPlaygroundResult | null>(null);

  // Sign initial sample on mount so the user starts with a live valid vector.
  useEffect(() => {
    let cancelled = false;
    const initTs = Math.floor(Date.now() / 1000).toString();
    signStandardWebhook(SAMPLE_SECRET, 'evt_demo_playground_001', initTs, SAMPLE_BODY)
      .then((sig) => {
        if (!cancelled) {
          setWebhookTimestamp(initTs);
          setWebhookSignature(sig);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    verifyStandardWebhookPlayground({
      secret,
      webhookId,
      webhookTimestamp,
      webhookSignature,
      rawBody,
      lastVerifiedBody,
    })
      .then((res) => {
        if (!cancelled) {
          setResult(res);
          if (res.valid) {
            setLastVerifiedBody(rawBody);
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [secret, webhookId, webhookTimestamp, webhookSignature, rawBody, lastVerifiedBody]);

  const handleLoadFreshSample = async () => {
    const nowTs = Math.floor(Date.now() / 1000).toString();
    const sig = await signStandardWebhook(SAMPLE_SECRET, 'evt_demo_playground_001', nowTs, SAMPLE_BODY);
    setSecret(SAMPLE_SECRET);
    setWebhookId('evt_demo_playground_001');
    setWebhookTimestamp(nowTs);
    setRawBody(SAMPLE_BODY);
    setLastVerifiedBody(SAMPLE_BODY);
    setWebhookSignature(sig);
  };

  const handleMutateWhitespace = () => {
    try {
      const parsed = JSON.parse(rawBody);
      setRawBody(JSON.stringify(parsed, null, 2));
    } catch {
      setRawBody((prev) => `${prev}\n`);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-5 p-5">
      <div className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--hr-text)]">
              <KeyRound className="h-4 w-4 text-[var(--hr-accent-text)]" aria-hidden="true" />
              Client-Side Standard Webhooks Verify Playground
            </h2>
            <p className="mt-0.5 text-xs text-[var(--hr-text-subtle)]">
              Runs 100% locally in your browser via Web Crypto HMAC-SHA256. No secrets leave the client.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleLoadFreshSample()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 dark:text-slate-950"
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            Generate valid sample
          </button>
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handleMutateWhitespace}
            className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-bg)]"
          >
            Mutate whitespace (format JSON)
          </button>
          <button
            type="button"
            onClick={() => setWebhookTimestamp(String(Math.floor(Date.now() / 1000) - 600))}
            className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-bg)]"
          >
            Expire timestamp (-10m)
          </button>
          <button
            type="button"
            onClick={() => setSecret('whsec_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=')}
            className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-bg)]"
          >
            Test wrong secret
          </button>
          <button
            type="button"
            onClick={() => setSecret('invalid-not-base64')}
            className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-bg)]"
          >
            Test bad secret encoding
          </button>
          <button
            type="button"
            onClick={() => setWebhookSignature('not_a_v1_header')}
            className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2.5 py-1 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-bg)]"
          >
            Test malformed header
          </button>
        </div>
      </div>

      {/* Verdict Banner */}
      {result && (
        <div
          role="status"
          aria-live="polite"
          className={
            result.valid
              ? 'rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4 text-emerald-900 dark:text-emerald-100'
              : 'rounded-lg border border-rose-500/30 bg-rose-500/10 p-4 text-rose-900 dark:text-rose-100'
          }
        >
          <div className="flex items-start gap-3">
            {result.valid ? (
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            ) : (
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">
                  {result.valid ? 'Verified' : 'Verification Failed'}
                </span>
                {result.reason && (
                  <span className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 font-mono text-xs font-semibold">
                    {result.reason}
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs opacity-90">{result.detail}</p>
              {!result.valid && result.expectedSignature && (
                <p className="mt-2 break-all font-mono text-[11px] opacity-80">
                  Expected for current inputs: {result.expectedSignature}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Inputs */}
      <div className="grid grid-cols-1 gap-4 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-4 md:grid-cols-2">
        <div className="md:col-span-2">
          <label
            htmlFor="verify-secret"
            className="block text-xs font-semibold text-[var(--hr-text)]"
          >
            Signing secret (<code className="font-mono">whsec_&lt;base64&gt;</code>)
          </label>
          <input
            id="verify-secret"
            type="text"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder="whsec_..."
            className="mt-1 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-bg)] px-3 py-2 font-mono text-xs text-[var(--hr-text)]"
          />
        </div>

        <div>
          <label
            htmlFor="verify-webhook-id"
            className="block text-xs font-semibold text-[var(--hr-text)]"
          >
            webhook-id
          </label>
          <input
            id="verify-webhook-id"
            type="text"
            value={webhookId}
            onChange={(e) => setWebhookId(e.target.value)}
            className="mt-1 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-bg)] px-3 py-2 font-mono text-xs text-[var(--hr-text)]"
          />
        </div>

        <div>
          <div className="flex items-center justify-between">
            <label
              htmlFor="verify-webhook-timestamp"
              className="block text-xs font-semibold text-[var(--hr-text)]"
            >
              webhook-timestamp (unix seconds)
            </label>
            <button
              type="button"
              onClick={() => setWebhookTimestamp(Math.floor(Date.now() / 1000).toString())}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--hr-accent-text)] hover:underline"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              Now
            </button>
          </div>
          <input
            id="verify-webhook-timestamp"
            type="text"
            value={webhookTimestamp}
            onChange={(e) => setWebhookTimestamp(e.target.value)}
            className="mt-1 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-bg)] px-3 py-2 font-mono text-xs text-[var(--hr-text)]"
          />
        </div>

        <div className="md:col-span-2">
          <label
            htmlFor="verify-webhook-signature"
            className="block text-xs font-semibold text-[var(--hr-text)]"
          >
            webhook-signature
          </label>
          <input
            id="verify-webhook-signature"
            type="text"
            value={webhookSignature}
            onChange={(e) => setWebhookSignature(e.target.value)}
            placeholder="v1,<base64>"
            className="mt-1 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-bg)] px-3 py-2 font-mono text-xs text-[var(--hr-text)]"
          />
        </div>

        <div className="md:col-span-2">
          <div className="flex items-center justify-between">
            <label
              htmlFor="verify-raw-body"
              className="block text-xs font-semibold text-[var(--hr-text)]"
            >
              Raw HTTP request body (exact bytes)
            </label>
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--hr-text-subtle)]">
              <AlertCircle className="h-3 w-3" aria-hidden="true" />
              {new TextEncoder().encode(rawBody).length} bytes
            </span>
          </div>
          <textarea
            id="verify-raw-body"
            rows={7}
            value={rawBody}
            onChange={(e) => setRawBody(e.target.value)}
            spellCheck={false}
            className="mt-1 w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-code-bg)] p-3 font-mono text-xs text-[var(--hr-text)]"
          />
        </div>
      </div>
    </div>
  );
}
