import { useId, useState } from 'react';
import { BookOpen, Eye, EyeOff, KeyRound, ShieldCheck, Terminal } from 'lucide-react';
import { MOCK_DEFAULT_API_KEY } from '../api/authStorage';

interface LoginScreenProps {
  onLogin: (apiKey: string) => Promise<void>;
  errorMessage?: string | null;
  useMock?: boolean;
  onBackToOverview?: () => void;
}

export function LoginScreen({
  onLogin,
  errorMessage,
  useMock = false,
  onBackToOverview,
}: LoginScreenProps) {
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const errorId = useId();
  const hintId = useId();

  const displayError = localError ?? errorMessage ?? null;

  const runLogin = async (candidateKey: string) => {
    setLocalError(null);
    setSubmitting(true);
    try {
      await onLogin(candidateKey);
    } catch (err: unknown) {
      setLocalError(
        err instanceof Error ? err.message : 'Invalid or revoked API key.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setLocalError('Enter your HookRelay API key (starts with hrk_).');
      return;
    }
    await runLogin(trimmed);
  };

  return (
    <div className="flex min-h-dvh items-center justify-center bg-[var(--hr-bg)] px-4 py-10 text-[var(--hr-text)]">
      <main className="w-full max-w-md rounded-2xl border border-[var(--hr-border)] bg-[var(--hr-panel)] p-6 shadow-sm">
        {onBackToOverview && (
          <div className="mb-3">
            <button
              type="button"
              onClick={onBackToOverview}
              className="cursor-pointer font-mono text-xs text-[var(--hr-text-subtle)] transition-colors hover:text-[var(--hr-text)]"
            >
              ← Back to Overview
            </button>
          </div>
        )}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--hr-border)] pb-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-b from-[#ff9447] to-[#c45712] text-white shadow-sm ring-1 ring-inset ring-white/20">
              <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5.5 16.5V11a6.5 6.5 0 0 1 13 0v5.5" />
                <path d="M9.5 16.5v-5a2.5 2.5 0 0 1 5 0v7" />
                <circle cx="14.5" cy="18.5" r="1.6" fill="#0A0D12" stroke="white" strokeWidth="1.4" />
              </svg>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold tracking-tight text-[var(--hr-text)]">
                  HookRelay Console
                </h1>
                <span className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--hr-text-subtle)]">
                  M4
                </span>
              </div>
              <p className="text-xs text-[var(--hr-text-subtle)]">
                Authenticate with a tenant API key to inspect webhooks.
              </p>
            </div>
          </div>
          <a
            href="/docs/"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2.5 py-1 text-[11px] font-medium text-[var(--hr-text-muted)] hover:text-[var(--hr-text)]"
          >
            <BookOpen className="h-3 w-3" aria-hidden="true" />
            Docs
          </a>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-5 space-y-4">
          <div>
            <label
              htmlFor="hookrelay-api-key"
              className="block text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]"
            >
              Tenant API Key
            </label>
            <div className="relative mt-1.5">
              <input
                id="hookrelay-api-key"
                type={showKey ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  if (localError) setLocalError(null);
                }}
                placeholder="hrk_xxxxxxxx_..."
                disabled={submitting}
                aria-invalid={displayError ? 'true' : undefined}
                aria-describedby={displayError ? `${errorId} ${hintId}` : hintId}
                className="w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] py-2 pr-10 pl-3 font-mono text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)]"
              />
              <button
                type="button"
                onClick={() => setShowKey((prev) => !prev)}
                aria-label={showKey ? 'Hide API key' : 'Show API key'}
                aria-pressed={showKey}
                className="absolute inset-y-0 right-0 flex min-w-9 items-center justify-center px-2.5 text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]"
              >
                {showKey ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          {displayError && (
            <div
              id={errorId}
              role="alert"
              className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
            >
              {displayError}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--hr-accent)] px-4 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60 dark:text-slate-950"
          >
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            {submitting ? 'Verifying via /v1/me...' : 'Sign in with API Key'}
          </button>

          {useMock && (
            <button
              type="button"
              disabled={submitting}
              onClick={() => void runLogin(MOCK_DEFAULT_API_KEY)}
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-4 py-2 text-xs font-medium text-[var(--hr-text)] transition-colors hover:bg-[var(--hr-panel)] disabled:opacity-60"
            >
              Use Mock Demo Key
            </button>
          )}
        </form>

        <div
          id={hintId}
          className="mt-5 space-y-2 rounded-xl border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3 text-[11px] text-[var(--hr-text-subtle)]"
        >
          <div className="flex items-center gap-1.5 font-semibold text-[var(--hr-text-muted)]">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            Session-scoped authentication
          </div>
          <p>
            Your key is kept only in <code className="font-mono">sessionStorage</code> for this
            browser tab and sent via <code className="font-mono">Authorization: Bearer</code>{' '}
            (never in URLs).
          </p>
          <div className="flex items-start gap-1.5 pt-1">
            <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <code className="block break-all font-mono text-[10px] text-[var(--hr-text-muted)]">
              docker compose exec backend /app/hookrelay admin create-tenant --name demo
            </code>
          </div>
        </div>
      </main>
    </div>
  );
}
