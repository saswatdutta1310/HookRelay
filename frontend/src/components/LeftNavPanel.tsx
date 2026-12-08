import {
  Activity,
  BookOpen,
  Database,
  FlaskConical,
  KeyRound,
  LogOut,
  Plus,
  Radio,
  Send,
  Shield,
  ShieldCheck,
  Skull,
  Webhook,
} from 'lucide-react';
import type { Endpoint, MeResponse, StatsResponse } from '../api/types';
import { CircuitStateBadge } from './EndpointDetailSection';
import { EndpointStatusBadge } from './StatusBadge';

export type NavSection =
  | 'deliveries'
  | 'dead-letters'
  | 'events'
  | 'endpoints'
  | 'api-keys'
  | 'lab'
  | 'verify'
  | 'attack-lab';

interface LeftNavPanelProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  onOpenRegisterEndpoint: () => void;
  onOpenSendEvent: () => void;
  healthStatus: 'loading' | 'ok' | 'error';
  redisStatus: 'up' | 'down' | null;
  stats: StatsResponse | null;
  useMock: boolean;
  me: MeResponse | null;
  onLogout: () => void;
  endpoints: Endpoint[];
  counts: {
    deliveries: number;
    'dead-letters': number;
    events: number;
    endpoints: number;
    'api-keys'?: number;
    lab?: number;
    verify?: number;
    'attack-lab'?: number;
  };
  selectedEndpointFilter: string | null;
  onSelectEndpointFilter: (endpointId: string | null) => void;
}

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  icon: typeof Activity;
  badgeText?: string;
}> = [
  { id: 'deliveries', label: 'Deliveries', icon: Activity },
  { id: 'dead-letters', label: 'Dead letters', icon: Skull },
  { id: 'events', label: 'Events', icon: Send },
  { id: 'endpoints', label: 'Endpoints', icon: Webhook },
  { id: 'api-keys', label: 'API Keys', icon: ShieldCheck },
  { id: 'lab', label: 'Lab', icon: FlaskConical, badgeText: 'Chaos' },
  { id: 'verify', label: 'Verify', icon: KeyRound, badgeText: 'HMAC' },
  { id: 'attack-lab', label: 'Attack Lab', icon: Shield, badgeText: 'SSRF' },
];

export function LeftNavPanel({
  activeSection,
  onSelectSection,
  onOpenRegisterEndpoint,
  onOpenSendEvent,
  healthStatus,
  redisStatus,
  stats,
  useMock,
  me,
  onLogout,
  endpoints,
  counts,
  selectedEndpointFilter,
  onSelectEndpointFilter,
}: LeftNavPanelProps) {
  return (
    <aside
      aria-label="Console navigation"
      className="flex w-full shrink-0 flex-col border-b border-[var(--hr-border)] bg-[var(--hr-panel)] lg:h-full lg:w-68 lg:border-r lg:border-b-0"
    >
      <div className="flex items-center justify-between border-b border-[var(--hr-border)] px-4 py-3.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--hr-accent-soft)] text-[var(--hr-accent-text)]">
            <Radio className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-semibold tracking-tight text-[var(--hr-text)]">
                HookRelay
              </span>
              <span className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--hr-text-subtle)]">
                M4
              </span>
            </div>
            <p className="text-[11px] text-[var(--hr-text-subtle)]">
              Delivery Console
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <a
            href="/docs/"
            target="_blank"
            rel="noopener noreferrer"
            title="OpenAPI Swagger UI"
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-1 text-[11px] font-medium text-[var(--hr-text-muted)] hover:text-[var(--hr-text)]"
          >
            <BookOpen className="h-3 w-3" aria-hidden="true" />
            Docs
          </a>
          <button
            type="button"
            onClick={onLogout}
            aria-label="Logout"
            title="Sign out"
            className="inline-flex min-h-7 min-w-7 items-center justify-center gap-1 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-1 text-[11px] font-medium text-[var(--hr-text-muted)] hover:border-rose-500/40 hover:text-rose-600 dark:hover:text-rose-300"
          >
            <LogOut className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      {me && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--hr-border)] bg-[var(--hr-panel)] px-4 py-2 text-[11px]">
          <span className="truncate font-medium text-[var(--hr-text)]" title={me.tenant.name}>
            Tenant: <span className="font-mono">{me.tenant.name}</span>
          </span>
          <span className="shrink-0 rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--hr-text-subtle)]">
            {me.api_key.prefix}
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-4 py-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--hr-text-muted)]">
          <span
            className={
              healthStatus === 'ok'
                ? 'h-2 w-2 rounded-full bg-emerald-500'
                : healthStatus === 'error'
                  ? 'h-2 w-2 rounded-full bg-rose-500'
                  : 'h-2 w-2 animate-pulse rounded-full bg-amber-500'
            }
          />
          {healthStatus === 'ok'
            ? 'API Healthy'
            : healthStatus === 'error'
              ? 'API Unreachable'
              : 'Checking /healthz'}
        </span>
        <div className="flex items-center gap-1.5">
          {redisStatus && (
            <span
              className={
                redisStatus === 'up'
                  ? 'inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300'
                  : 'inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300'
              }
              title={
                redisStatus === 'up'
                  ? 'Redis wake-up channel connected'
                  : 'Redis unavailable; worker polling Postgres'
              }
            >
              Redis {redisStatus}
            </span>
          )}
          <span
            className="inline-flex items-center gap-1 rounded border border-[var(--hr-border)] bg-[var(--hr-panel)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--hr-text-subtle)]"
            title={
              useMock
                ? 'Running against in-memory contract mock (VITE_USE_MOCK=true)'
                : 'Proxying /v1 and /healthz to http://localhost:8080'
            }
          >
            <Database className="h-2.5 w-2.5" aria-hidden="true" />
            {useMock ? 'MOCK' : 'LIVE'}
          </span>
        </div>
      </div>

      {stats && (
        <div className="grid grid-cols-3 gap-1.5 border-b border-[var(--hr-border)] px-3 py-2 text-center font-mono text-[10px]">
          <div className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-1">
            <div className="text-[var(--hr-text-subtle)]">PENDING</div>
            <div className="font-semibold tabular-nums text-[var(--hr-text)]">
              {stats.deliveries.pending + stats.deliveries.delivering}
            </div>
          </div>
          <div className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-1">
            <div className="text-[var(--hr-text-subtle)]">RETRYING</div>
            <div className="font-semibold tabular-nums text-amber-700 dark:text-amber-300">
              {stats.deliveries.retrying}
            </div>
          </div>
          <div className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-1.5 py-1">
            <div className="text-[var(--hr-text-subtle)]">DEAD</div>
            <div className="font-semibold tabular-nums text-rose-700 dark:text-rose-300">
              {stats.deliveries.dead}
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 px-3 pt-3 lg:grid-cols-1">
        <button
          type="button"
          onClick={onOpenSendEvent}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)] dark:text-slate-950"
        >
          <Send className="h-3.5 w-3.5" aria-hidden="true" />
          Send Event
        </button>
        <button
          type="button"
          onClick={onOpenRegisterEndpoint}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-3 py-2 text-xs font-semibold text-[var(--hr-text)] transition-colors hover:bg-[var(--hr-panel-muted)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hr-accent)]"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Register Endpoint
        </button>
      </div>

      <nav aria-label="Primary" className="flex gap-1 overflow-x-auto px-3 py-3 lg:flex-col lg:overflow-visible">
        {NAV_ITEMS.map(({ id, label, icon: Icon, badgeText }) => {
          const isActive = activeSection === id;
          const count = counts[id];
          return (
            <button
              key={id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => onSelectSection(id)}
              className={
                isActive
                  ? 'flex shrink-0 items-center justify-between gap-2 rounded-lg bg-[var(--hr-accent-soft)] px-3 py-2 text-left text-sm font-medium text-[var(--hr-accent-text)] transition-colors'
                  : 'flex shrink-0 items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-[var(--hr-text-muted)] transition-colors hover:bg-[var(--hr-panel-muted)] hover:text-[var(--hr-text)]'
              }
            >
              <span className="flex items-center gap-2.5">
                <Icon className="h-4 w-4" aria-hidden="true" />
                {label}
              </span>
              {count !== undefined ? (
                <span className="rounded-md bg-[var(--hr-panel)]/80 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--hr-text-subtle)]">
                  {count}
                </span>
              ) : (
                <span className="rounded-md bg-[var(--hr-panel)]/80 px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--hr-text-subtle)]">
                  {badgeText ?? 'Tool'}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="hidden min-h-0 flex-1 flex-col border-t border-[var(--hr-border)] lg:flex">
        <div className="flex items-center justify-between px-4 py-2.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
            Filter by Endpoint
          </span>
          {selectedEndpointFilter && (
            <button
              type="button"
              onClick={() => onSelectEndpointFilter(null)}
              className="text-[11px] font-medium text-[var(--hr-accent-text)] hover:underline"
            >
              Clear
            </button>
          )}
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto px-3 pb-4">
          {endpoints.length === 0 ? (
            <p className="rounded-lg border border-dashed border-[var(--hr-border)] px-3 py-4 text-center text-[11px] text-[var(--hr-text-subtle)]">
              No endpoints registered yet.
            </p>
          ) : (
            endpoints.map((ep) => {
            const isSelected = selectedEndpointFilter === ep.id;
            return (
              <button
                key={ep.id}
                type="button"
                onClick={() => {
                  onSelectEndpointFilter(isSelected ? null : ep.id);
                  if (activeSection !== 'deliveries' && activeSection !== 'dead-letters') {
                    onSelectSection('deliveries');
                  }
                }}
                className={
                  isSelected
                    ? 'w-full rounded-lg border border-[var(--hr-accent)]/40 bg-[var(--hr-accent-soft)] p-2.5 text-left transition-colors'
                    : 'w-full rounded-lg border border-transparent p-2.5 text-left transition-colors hover:border-[var(--hr-border)] hover:bg-[var(--hr-panel-muted)]'
                }
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs font-medium text-[var(--hr-text)]">
                    {ep.url.replace(/^https?:\/\//, '')}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <EndpointStatusBadge status={ep.status} />
                    {ep.circuit.state !== 'closed' && (
                      <CircuitStateBadge
                        state={ep.circuit.state}
                        openUntil={ep.circuit.open_until}
                      />
                    )}
                  </div>
                  <span className="font-mono text-[10px] text-[var(--hr-text-subtle)]">
                    {ep.event_types.length === 0 ? '*' : `${ep.event_types.length} types`}
                  </span>
                </div>
              </button>
            );
          })
          )}
        </div>
      </div>
    </aside>
  );
}
