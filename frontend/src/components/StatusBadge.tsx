import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Loader2,
  PauseCircle,
  RotateCcw,
  ShieldBan,
  Skull,
} from 'lucide-react';
import type { DeliveryState, EndpointStatus, ErrorClass } from '../api/types';

export function DeliveryStateBadge({ state }: { state: DeliveryState }) {
  switch (state) {
    case 'succeeded':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
          succeeded
        </span>
      );
    case 'pending':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-slate-500/25 bg-slate-500/10 px-2 py-0.5 text-xs font-medium text-slate-700 dark:text-slate-300">
          <Clock className="h-3.5 w-3.5" aria-hidden="true" />
          pending
        </span>
      );
    case 'delivering':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-sky-500/25 bg-sky-500/10 px-2 py-0.5 text-xs font-medium text-sky-700 dark:text-sky-300">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          delivering
        </span>
      );
    case 'retrying':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          retrying
        </span>
      );
    case 'dead':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-xs font-medium text-rose-700 dark:text-rose-300">
          <Skull className="h-3.5 w-3.5" aria-hidden="true" />
          dead
        </span>
      );
    case 'blocked':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-fuchsia-500/30 bg-fuchsia-500/10 px-2 py-0.5 text-xs font-medium text-fuchsia-700 dark:text-fuchsia-300">
          <ShieldBan className="h-3.5 w-3.5" aria-hidden="true" />
          blocked
        </span>
      );
  }
}

export function EndpointStatusBadge({ status }: { status: EndpointStatus }) {
  switch (status) {
    case 'active':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
          active
        </span>
      );
    case 'degraded':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          degraded
        </span>
      );
    case 'paused':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-orange-500/30 bg-orange-500/10 px-2 py-0.5 text-xs font-medium text-orange-800 dark:text-orange-300">
          <PauseCircle className="h-3 w-3" aria-hidden="true" />
          paused
        </span>
      );
    case 'disabled':
      return (
        <span className="inline-flex items-center gap-1 rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-xs font-medium text-rose-700 dark:text-rose-300">
          <Ban className="h-3 w-3" aria-hidden="true" />
          disabled
        </span>
      );
  }
}

export function ErrorClassBadge({ errorClass }: { errorClass: ErrorClass | null }) {
  if (errorClass === null) {
    return (
      <span className="inline-flex items-center rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--hr-text-subtle)]">
        —
      </span>
    );
  }
  const isOk = errorClass === 'none';
  return (
    <span
      className={
        isOk
          ? 'inline-flex items-center rounded border border-emerald-500/20 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-300'
          : 'inline-flex items-center rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-800 dark:text-amber-300'
      }
    >
      {errorClass}
    </span>
  );
}
