import { useState } from 'react';
import { Eye, EyeOff, KeyRound, Radio, ShieldCheck, Terminal } from 'lucide-react';

interface LoginScreenProps {
  onLogin: (apiKey: string) => Promise<void>;
  errorMessage?: string | null;
  useMock?: boolean;
}

export function LoginScreen({ onLogin, errorMessage, useMock = false }: LoginScreenProps) {
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayError = localError ?? errorMessage ?? null;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setLocalError('Enter your HookRelay API key (starts with hrk_).');
      return;
    }
    setLocalError(null);
    setSubmitting(true);
    try {
      await onLogin(trimmed);
    } catch (err: unknown) {
      setLocalError(
        err instanceof Error ? err.message : 'Invalid or revoked API key.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-dvh items-center justify-center bg-[var(--hr-bg)] px-4 py-10 text-[var(--hr-text)]">
      <div className="w-full max-w-md rounded-2xl border border-[var(--hr-border)] bg-[var(--hr-panel)] p-6 shadow-sm">
        <div className="flex items-center gap-3 border-b border-[var(--hr-border)] pb-4">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--hr-accent-soft)] text-[var(--hr-accent-text)]">
            <Radio className="h-5 w-5" aria-hidden="true" />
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
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="hrk_xxxxxxxx_..."
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] py-2 pr-10 pl-3 font-mono text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowKey((prev) => !prev)}
                aria-label={showKey ? 'Hide API key' : 'Show API key'}
                className="absolute inset-y-0 right-0 flex items-center px-2.5 text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]"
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
              onClick={() =>
                void onLogin('hrk_mockdemo_bW9ja19kZWZhdWx0X2tleV8zMl9ieXRlc19sb25nMDA')
              }
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-4 py-2 text-xs font-medium text-[var(--hr-text)] transition-colors hover:bg-[var(--hr-panel)]"
            >
              Use Mock Demo Key
            </button>
          )}
        </form>

        <div className="mt-5 space-y-2 rounded-xl border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] p-3 text-[11px] text-[var(--hr-text-subtle)]">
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
      </div>
    </div>
  );
}
