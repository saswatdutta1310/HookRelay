import { Clock } from 'lucide-react';
import type { DeliveryState, StatsResponse } from '../api/types';
import { formatDurationSecs } from '../utils/format';

interface StatsBarProps {
  stats: StatsResponse | null;
  loading: boolean;
  onSelectState?: (state: DeliveryState) => void;
}

const STAT_METRICS: Array<{
  state: DeliveryState;
  label: string;
  valueClass: string;
  dotClass: string;
}> = [
  {
    state: 'pending',
    label: 'Pending',
    valueClass: 'text-slate-700 dark:text-slate-200',
    dotClass: 'bg-slate-400',
  },
  {
    state: 'delivering',
    label: 'Delivering',
    valueClass: 'text-sky-700 dark:text-sky-300',
    dotClass: 'bg-sky-500',
  },
  {
    state: 'retrying',
    label: 'Retrying',
    valueClass: 'text-amber-700 dark:text-amber-300',
    dotClass: 'bg-amber-500',
  },
  {
    state: 'succeeded',
    label: 'Succeeded',
    valueClass: 'text-emerald-700 dark:text-emerald-300',
    dotClass: 'bg-emerald-500',
  },
  {
    state: 'dead',
    label: 'Dead',
    valueClass: 'text-rose-700 dark:text-rose-300',
    dotClass: 'bg-rose-500',
  },
  {
    state: 'blocked',
    label: 'Blocked',
    valueClass: 'text-fuchsia-700 dark:text-fuchsia-300',
    dotClass: 'bg-fuchsia-500',
  },
];

export function StatsBar({ stats, loading, onSelectState }: StatsBarProps) {
  const oldestPendingLabel = stats
    ? stats.oldest_pending_age_secs !== null
      ? formatDurationSecs(stats.oldest_pending_age_secs)
      : 'None'
    : '—';

  return (
    <section
      aria-label="Queue statistics"
      className="border-b border-[var(--hr-border)] bg-[var(--hr-panel)] px-5 py-2.5"
    >
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        {STAT_METRICS.map(({ state, label, valueClass, dotClass }) => {
          const count = stats ? stats.deliveries[state] : null;
          const Tag = onSelectState ? 'button' : 'div';
          return (
            <Tag
              key={state}
              {...(onSelectState
                ? {
                    type: 'button' as const,
                    onClick: () => onSelectState(state),
                    title: `Filter deliveries by ${state}`,
                  }
                : {})}
              className="flex items-center justify-between gap-2 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-1.5 text-left transition-colors hover:border-[var(--hr-border-strong)]"
            >
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--hr-text-subtle)]">
                <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
                {label}
              </span>
              <span className={`font-mono text-sm font-semibold tabular-nums ${valueClass}`}>
                {loading && count === null ? '…' : (count ?? 0).toLocaleString()}
              </span>
            </Tag>
          );
        })}

        <div
          className="col-span-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-1.5 sm:col-span-2 lg:col-span-1"
          title="Age of the oldest delivery currently waiting in pending state"
        >
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--hr-text-subtle)]">
            <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
            Oldest pending
          </span>
          <span className="font-mono text-sm font-semibold tabular-nums text-[var(--hr-text)]">
            {loading && !stats ? '…' : oldestPendingLabel}
          </span>
        </div>
      </div>
    </section>
  );
}
