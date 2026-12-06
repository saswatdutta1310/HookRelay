import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, KeyRound, Loader2, ShieldAlert, X } from 'lucide-react';
import { apiClient } from '../api/client';

const OVERLAP_PRESETS = [
  { label: '0s (immediate)', val: '0' },
  { label: '1h (3600s)', val: '3600' },
  { label: '24h (86400s)', val: '86400' },
  { label: '7d (604800s)', val: '604800' },
] as const;

interface RotateSecretDialogProps {
  open: boolean;
  endpointId: string;
  endpointUrl: string;
  onClose: () => void;
  onRotated?: (overlapSecs: number) => void;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(', ');
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true',
  );
}

/** Accessible modal dialog for rotating an endpoint signing secret and revealing the new secret once. */
export function RotateSecretDialog(props: RotateSecretDialogProps) {
  if (!props.open) return null;
  return (
    <RotateSecretDialogContent
      endpointId={props.endpointId}
      endpointUrl={props.endpointUrl}
      onClose={props.onClose}
      onRotated={props.onRotated}
    />
  );
}

function RotateSecretDialogContent({
  endpointId,
  endpointUrl,
  onClose,
  onRotated,
}: Omit<RotateSecretDialogProps, 'open'>) {
  const titleId = useId();
  const descId = useId();
  const overlapInputId = useId();
  const overlapHelpId = useId();
  const overlapErrorId = useId();

  const dialogRef = useRef<HTMLDivElement>(null);
  const overlapInputRef = useRef<HTMLInputElement>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  const [overlapInput, setOverlapInput] = useState<string>('86400');
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [rotating, setRotating] = useState<boolean>(false);
  const [revealedSecret, setRevealedSecret] = useState<{
    secret: string;
    overlapSecs: number;
  } | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const handleClose = useCallback(() => {
    if (rotating) return;
    setRevealedSecret(null);
    onClose();
  }, [onClose, rotating]);

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const rafId = window.requestAnimationFrame(() => {
      overlapInputRef.current?.focus();
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      if (previousFocus?.isConnected) {
        previousFocus.focus();
      }
    };
  }, []);

  useEffect(() => {
    if (revealedSecret) {
      copyButtonRef.current?.focus();
    }
  }, [revealedSecret]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handleClose();
        return;
      }

      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) return;

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;

        if (event.shiftKey) {
          if (active === first || !dialogRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialogRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [handleClose]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (rotating) return;

    const trimmed = overlapInput.trim();
    const parsed = Number.parseInt(trimmed, 10);
    if (!/^\d+$/.test(trimmed) || Number.isNaN(parsed) || parsed < 0 || parsed > 604800) {
      setRotateError('Overlap seconds must be an integer between 0 and 604800 (7 days).');
      overlapInputRef.current?.focus();
      return;
    }

    setRotateError(null);
    setRotating(true);
    try {
      const res = await apiClient.rotateEndpointSecret(endpointId, parsed);
      setRevealedSecret({ secret: res.secret, overlapSecs: parsed });
      setCopied(false);
      setCopyError(null);
      onRotated?.(parsed);
    } catch (err: unknown) {
      setRotateError(err instanceof Error ? err.message : 'Failed to rotate signing secret.');
    } finally {
      setRotating(false);
    }
  };

  const handleCopySecret = async () => {
    if (!revealedSecret) return;
    setCopyError(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(revealedSecret.secret);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopyError('Clipboard unavailable; select the secret text and copy manually.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        aria-hidden="true"
        onClick={handleClose}
        className="fixed inset-0 bg-slate-950/60 backdrop-blur-[1px]"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="relative z-10 w-full max-w-md rounded-xl border border-[var(--hr-border)] bg-[var(--hr-panel)] p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div
              className={
                revealedSecret
                  ? 'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-amber-500/35 bg-amber-500/10 text-amber-600 dark:text-amber-300'
                  : 'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] text-[var(--hr-accent-text)]'
              }
            >
              {revealedSecret ? (
                <ShieldAlert className="h-4 w-4" aria-hidden="true" />
              ) : (
                <KeyRound className="h-4 w-4" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="text-sm font-semibold text-[var(--hr-text)]">
                {revealedSecret
                  ? 'Save new signing secret — shown once'
                  : 'Rotate signing secret'}
              </h2>
              <p id={descId} className="mt-1 break-all text-xs text-[var(--hr-text-muted)]">
                {revealedSecret
                  ? revealedSecret.overlapSecs === 0
                    ? 'Previous secret expired immediately. Save this key now; it cannot be shown again.'
                    : `Previous secret remains valid alongside this key for ${revealedSecret.overlapSecs}s.`
                  : `Generate a new Standard Webhooks secret for ${endpointUrl.replace(/^https?:\/\//, '')}.`}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            disabled={rotating}
            aria-label="Close rotate secret dialog"
            className="rounded-md p-1 text-[var(--hr-text-subtle)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)] disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {revealedSecret ? (
          <div className="mt-4 space-y-3">
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
              <p className="text-xs font-medium text-amber-900 dark:text-amber-200">
                Copy this secret before closing — closing clears it from memory permanently.
              </p>
              <div className="mt-2.5 flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={revealedSecret.secret}
                  aria-label="New endpoint signing secret"
                  onFocus={(e) => e.currentTarget.select()}
                  className="min-w-0 flex-1 rounded-md border border-amber-500/35 bg-[var(--hr-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)]"
                />
                <button
                  ref={copyButtonRef}
                  type="button"
                  onClick={() => void handleCopySecret()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-amber-500/40 bg-[var(--hr-panel)] px-2.5 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)]"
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
              <div aria-live="polite" className="mt-2 min-h-4 text-[11px]">
                {copyError ? (
                  <span className="text-rose-700 dark:text-rose-300">{copyError}</span>
                ) : copied ? (
                  <span className="text-emerald-700 dark:text-emerald-300">
                    New signing secret copied to clipboard.
                  </span>
                ) : (
                  <span className="text-amber-800/90 dark:text-amber-200/80">
                    Both secrets will sign webhook-signature headers during the overlap window.
                  </span>
                )}
              </div>
            </div>

            <div className="flex justify-end border-t border-[var(--hr-border)] pt-3.5">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg bg-[var(--hr-accent)] px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-slate-950"
              >
                I have saved this secret
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} noValidate className="mt-4 space-y-3">
            <div>
              <label
                htmlFor={overlapInputId}
                className="block text-xs font-medium text-[var(--hr-text)]"
              >
                Overlap seconds
              </label>
              <input
                ref={overlapInputRef}
                id={overlapInputId}
                type="number"
                min={0}
                max={604800}
                step={1}
                value={overlapInput}
                onChange={(e) => {
                  setOverlapInput(e.target.value);
                  if (rotateError) setRotateError(null);
                }}
                aria-invalid={Boolean(rotateError)}
                aria-describedby={
                  rotateError ? `${overlapHelpId} ${overlapErrorId}` : overlapHelpId
                }
                className="mt-1.5 w-full rounded-md border border-[var(--hr-border)] bg-[var(--hr-bg)] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[var(--hr-text)]"
              />
              <p id={overlapHelpId} className="mt-1.5 text-[11px] text-[var(--hr-text-subtle)]">
                Duration (0–604800s) that the previous secret stays valid for dual-signing
                zero-downtime rotation.
              </p>

              <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Overlap presets">
                {OVERLAP_PRESETS.map((preset) => {
                  const selected = overlapInput.trim() === preset.val;
                  return (
                    <button
                      key={preset.val}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        setOverlapInput(preset.val);
                        setRotateError(null);
                      }}
                      className={
                        selected
                          ? 'rounded border border-[var(--hr-accent)] bg-[var(--hr-accent-soft)] px-2 py-1 font-mono text-[11px] font-medium text-[var(--hr-accent-text)]'
                          : 'rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-1 font-mono text-[11px] text-[var(--hr-text-muted)] hover:text-[var(--hr-text)]'
                      }
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>

              {rotateError && (
                <p
                  id={overlapErrorId}
                  role="alert"
                  className="mt-2 text-xs text-rose-600 dark:text-rose-300"
                >
                  {rotateError}
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[var(--hr-border)] pt-3.5">
              <button
                type="button"
                onClick={handleClose}
                disabled={rotating}
                className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={rotating}
                aria-busy={rotating}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-slate-950"
              >
                {rotating && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Rotate Secret
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
