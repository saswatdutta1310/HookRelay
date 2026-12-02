import { useState } from 'react';
import { Check, Copy, ShieldAlert } from 'lucide-react';

interface OneTimeSecretCardProps {
  secret: string;
  endpointUrl: string;
  onDismiss: () => void;
}

export function OneTimeSecretCard({
  secret,
  endpointUrl,
  onDismiss,
}: OneTimeSecretCardProps) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const handleCopy = async () => {
    setCopyError(null);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(secret);
      } else {
        throw new Error('Clipboard API unavailable');
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopyError('Copy blocked by browser; select the secret text and press Ctrl+C / Cmd+C.');
    }
  };

  return (
    <section
      aria-label="One-time endpoint secret"
      role="status"
      className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3.5"
    >
      <div className="flex items-start gap-2">
        <ShieldAlert
          className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <h3 className="text-xs font-semibold text-amber-900 dark:text-amber-200">
            Save your signing secret now — it is not shown again
          </h3>
          <p className="mt-0.5 truncate text-[11px] text-amber-800/90 dark:text-amber-200/80">
            Issued once for <span className="font-mono">{endpointUrl}</span>.
          </p>
        </div>
      </div>

      <div className="mt-2.5 flex items-center gap-2">
        <input
          type="text"
          readOnly
          value={secret}
          aria-label="Endpoint signing secret"
          onFocus={(e) => e.currentTarget.select()}
          className="min-w-0 flex-1 rounded-md border border-amber-500/30 bg-[var(--hr-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)] focus:border-[var(--hr-accent)] focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-amber-500/40 bg-[var(--hr-panel)] px-2.5 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)]"
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              Copied
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              Copy
            </>
          )}
        </button>
      </div>

      <div aria-live="polite" className="mt-1.5 min-h-4 text-[11px]">
        {copyError ? (
          <span className="text-rose-700 dark:text-rose-300">{copyError}</span>
        ) : copied ? (
          <span className="text-emerald-700 dark:text-emerald-300">
            Secret copied to clipboard.
          </span>
        ) : (
          <span className="text-amber-800/90 dark:text-amber-200/80">
            Closing or switching away clears this secret from memory permanently.
          </span>
        )}
      </div>

      <div className="mt-2 flex justify-end">
        <button
          type="button"
          onClick={onDismiss}
          className="rounded px-2 py-1 text-[11px] font-medium text-amber-900 underline hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)] dark:text-amber-200"
        >
          I have saved this secret
        </button>
      </div>
    </section>
  );
}
