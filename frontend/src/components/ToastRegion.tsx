import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';

export type ToastVariant = 'success' | 'info' | 'warning' | 'error';

export interface ToastItem {
  id: string;
  variant: ToastVariant;
  title: string;
  message?: string;
}

interface ToastRegionProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

const VARIANT_STYLES: Record<
  ToastVariant,
  { container: string; icon: typeof Info; iconClass: string }
> = {
  success: {
    container:
      'border-emerald-500/35 bg-[var(--hr-panel)] text-[var(--hr-text)]',
    icon: CheckCircle2,
    iconClass: 'text-emerald-600 dark:text-emerald-300',
  },
  info: {
    container: 'border-sky-500/35 bg-[var(--hr-panel)] text-[var(--hr-text)]',
    icon: Info,
    iconClass: 'text-sky-600 dark:text-sky-300',
  },
  warning: {
    container: 'border-amber-500/40 bg-[var(--hr-panel)] text-[var(--hr-text)]',
    icon: AlertTriangle,
    iconClass: 'text-amber-600 dark:text-amber-300',
  },
  error: {
    container: 'border-rose-500/40 bg-[var(--hr-panel)] text-[var(--hr-text)]',
    icon: AlertCircle,
    iconClass: 'text-rose-600 dark:text-rose-300',
  },
};

export function ToastRegion({ toasts, onDismiss }: ToastRegionProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-label="Notifications"
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-full max-w-sm flex-col gap-2"
    >
      {toasts.map((toast) => {
        const style = VARIANT_STYLES[toast.variant];
        const Icon = style.icon;
        const isAlert = toast.variant === 'error' || toast.variant === 'warning';
        return (
          <div
            key={toast.id}
            role={isAlert ? 'alert' : 'status'}
            className={`pointer-events-auto flex items-start gap-2.5 rounded-xl border p-3.5 shadow-lg ${style.container}`}
          >
            <Icon
              className={`mt-0.5 h-4 w-4 shrink-0 ${style.iconClass}`}
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1 text-xs">
              <p className="font-semibold text-[var(--hr-text)]">{toast.title}</p>
              {toast.message && (
                <p className="mt-0.5 leading-relaxed text-[var(--hr-text-muted)]">
                  {toast.message}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label={`Dismiss ${toast.title}`}
              className="rounded p-0.5 text-[var(--hr-text-subtle)] hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
