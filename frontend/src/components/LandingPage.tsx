import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowRight,
  ChevronRight,
  FileCheck2,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
  Zap,
} from 'lucide-react';

export interface LandingPageProps {
  onOpenConsole: () => void;
  hasSession?: boolean;
}

interface PracticeTab {
  id: 'sse' | 'ssrf' | 'circuit' | 'signing';
  label: string;
  endpointHost: string;
  sidebarTitle: string;
  rows: Array<{
    method: string;
    path: string;
    status: number;
    latency: string;
    statusTone: 'ok' | 'err' | 'warn';
  }>;
  payload: string;
  highlights: Array<{ title: string; body: string }>;
}

const PRACTICE_TABS: PracticeTab[] = [
  {
    id: 'sse',
    label: 'Live SSE & Replay',
    endpointHost: 'hookrelay.local/v1/stream',
    sidebarTitle: 'ENDPOINTS',
    rows: [
      { method: 'POST', path: '/r/demo-orders · order.created', status: 200, latency: '18 ms', statusTone: 'ok' },
      { method: 'POST', path: '/r/demo-legacy · invoice.overdue', status: 503, latency: '42 ms', statusTone: 'err' },
      { method: 'POST', path: '/r/demo-fulfill · retry #2', status: 200, latency: '24 ms', statusTone: 'ok' },
    ],
    payload: `{
  "delivery_id": "del_0194b8c2",
  "event_type": "order.created",
  "attempt_no": 1,
  "error_class": "none",
  "duration_ms": 18
}`,
    highlights: [
      {
        title: '1-tx durability',
        body: 'Event and fan-out deliveries commit in one Postgres tx before 202 Accepted.',
      },
      {
        title: 'Explainable failures',
        body: 'Every attempt stores error_class, HTTP status, duration, and 2 KB response body.',
      },
      {
        title: 'Single & bulk replay',
        body: 'Replay any dead-letter delivery or bulk-replay up to 1,000 failed deliveries.',
      },
    ],
  },
  {
    id: 'ssrf',
    label: 'SSRF Attack Lab',
    endpointHost: 'POST /v1/ssrf/check',
    sidebarTitle: 'PRESETS',
    rows: [
      { method: 'CHK', path: 'http://169.254.169.254/latest/meta', status: 422, latency: '1 ms', statusTone: 'err' },
      { method: 'CHK', path: 'http://127.0.0.1:8080/v1/events', status: 422, latency: '1 ms', statusTone: 'err' },
      { method: 'CHK', path: 'http://receiver:9000/r/demo', status: 200, latency: '2 ms', statusTone: 'ok' },
    ],
    payload: `{
  "allowed": false,
  "category": "cloud_metadata",
  "resolved": [{ "ip": "169.254.169.254", "allowed": false }],
  "reason": "Blocked link-local / cloud metadata range"
}`,
    highlights: [
      {
        title: 'Single-resolve DNS pinning',
        body: 'Resolves once and pins the validated IP in reqwest to defeat DNS rebinding.',
      },
      {
        title: '15 classified ranges',
        body: 'Blocks loopback, RFC1918, CGNAT, ULA, metadata IPs, and alternate IPv4 encodings.',
      },
      {
        title: 'Explicit allowlists',
        body: 'Permits exact hostnames via SSRF_ALLOW_HOSTS while keeping metadata blocked.',
      },
    ],
  },
  {
    id: 'circuit',
    label: 'Circuit Breaker',
    endpointHost: 'endpoint · demo-analytics',
    sidebarTitle: 'STATES',
    rows: [
      { method: 'TRY', path: 'consecutive_failures = 5 -> OPEN', status: 503, latency: '31 ms', statusTone: 'err' },
      { method: 'HOLD', path: 'deliveries held (0 attempts burned)', status: 423, latency: '0 ms', statusTone: 'warn' },
      { method: 'PROBE', path: 'half_open atomic single probe', status: 200, latency: '19 ms', statusTone: 'ok' },
    ],
    payload: `{
  "circuit_state": "half_open",
  "consecutive_failures": 5,
  "circuit_probe_in_flight": true,
  "open_until": "2026-12-15T17:42:00Z"
}`,
    highlights: [
      {
        title: 'Stored in PostgreSQL',
        body: 'SELECT ... FOR UPDATE coordinates state across all concurrent worker tasks.',
      },
      {
        title: 'Zero wasted retries',
        body: 'Open circuits hold queued deliveries without incrementing attempt_count.',
      },
      {
        title: 'Exponential open window',
        body: 'Doubles open duration up to CB_MAX_OPEN_SECS on failed half-open probes.',
      },
    ],
  },
  {
    id: 'signing',
    label: 'HMAC Signing',
    endpointHost: 'Standard Webhooks · v1',
    sidebarTitle: 'ROTATION',
    rows: [
      { method: 'SIGN', path: 'webhook-id: evt_0194b8c2', status: 200, latency: '0.1 ms', statusTone: 'ok' },
      { method: 'HDR', path: 'webhook-signature: v1,g0hM9Ss... v1,k9pL2...', status: 200, latency: '0.1 ms', statusTone: 'ok' },
      { method: 'VRFY', path: 'Web Crypto HMAC-SHA256 match', status: 200, latency: '1 ms', statusTone: 'ok' },
    ],
    payload: `{
  "webhook_id": "evt_0194b8c2",
  "webhook_timestamp": 1765820400,
  "signatures": ["v1,g0hM9SsE+OTPJTGt/...", "v1,k9pL2xQ..."],
  "overlap_window_secs": 3600
}`,
    highlights: [
      {
        title: 'Standard Webhooks spec',
        body: 'Signs exact payload bytes with whsec_ keys and webhook-id/timestamp headers.',
      },
      {
        title: 'Zero-downtime rotation',
        body: 'Emits space-separated v1 signatures for both active secrets during overlap.',
      },
      {
        title: 'Client-side playground',
        body: 'Verify any signature directly in the browser using Web Crypto SubtleCrypto.',
      },
    ],
  },
];

const FAQS = [
  {
    q: 'What happens if Redis goes down or gets flushed?',
    a: 'Zero deliveries are lost. PostgreSQL 16 is the durable source of truth for events, deliveries, attempts, and circuit state. Redis is used only for low-latency worker wakeups (hookrelay:wake) and fixed-window rate limiting (which fails open with a warning metric if Redis is unreachable).',
  },
  {
    q: 'How does HookRelay prevent SSRF and DNS rebinding attacks?',
    a: 'Every endpoint URL is validated at registration, via dry-run (POST /v1/ssrf/check), and at send-time inside SsrfDnsResolver. It resolves DNS once, rejects loopback, RFC1918, CGNAT, link-local, cloud metadata (169.254.0.0/16), and alternate IPv4 notations, and pins the validated IP directly in reqwest.',
  },
  {
    q: 'Does HookRelay guarantee exactly-once or FIFO delivery?',
    a: 'No — HookRelay guarantees at-least-once delivery. Network timeouts after a receiver commits can cause retries, so receivers should be idempotent using the stable webhook-id header. Ingest supports Idempotency-Key deduplication.',
  },
  {
    q: 'How does zero-downtime secret rotation work?',
    a: 'Calling POST /v1/endpoints/{id}/rotate-secret with an overlap window keeps both the new and previous whsec_ secrets active. Outbound requests include space-separated v1,<sig> headers for both keys until the overlap expires.',
  },
  {
    q: 'How fast can I run the full stack locally?',
    a: 'Run "make up" (or "make demo" for pre-seeded healthy, retried, dead-letter, and open-circuit deliveries). Docker Compose starts PostgreSQL 16, Redis 7, the Rust backend/worker, the test receiver, and the nginx-served React console.',
  },
];

const HERO_TRAFFIC = [
  { method: 'POST', path: '/v1/events · order.created', status: '202', latency: '2 ms', tone: 'text-emerald-400' },
  { method: 'POST', path: '/r/demo-orders', status: '200', latency: '18 ms', tone: 'text-emerald-400' },
  { method: 'POST', path: '/r/demo-legacy', status: '503', latency: '42 ms', tone: 'text-rose-400' },
  { method: 'POST', path: '/r/demo-fulfillment', status: '200', latency: '23 ms', tone: 'text-emerald-400' },
];

const ENDPOINT_ROWS = [
  {
    name: 'demo-orders',
    role: 'ACTIVE',
    roleTone: 'border-emerald-500/40 text-emerald-300 bg-emerald-500/10',
    urls: '200 OK',
    metric: '1.4K',
    spark: 'M2 14 L12 11 L22 13 L32 7 L42 9 L52 4',
    lastActive: 'Now',
    orb: 'from-emerald-400 to-teal-600',
  },
  {
    name: 'demo-fulfillment',
    role: 'RETRYING',
    roleTone: 'border-amber-500/40 text-amber-300 bg-amber-500/10',
    urls: '503 -> 200',
    metric: '412',
    spark: 'M2 12 L12 14 L22 6 L32 10 L42 7 L52 5',
    lastActive: '14s ago',
    orb: 'from-amber-400 to-orange-600',
  },
  {
    name: 'demo-analytics',
    role: 'OPEN',
    roleTone: 'border-orange-500/40 text-orange-300 bg-orange-500/10',
    urls: 'HELD (5x)',
    metric: '89',
    spark: 'M2 6 L12 8 L22 12 L32 14 L42 14 L52 14',
    lastActive: '1m ago',
    orb: 'from-orange-400 to-rose-600',
  },
  {
    name: 'demo-legacy',
    role: 'DEAD',
    roleTone: 'border-rose-500/40 text-rose-300 bg-rose-500/10',
    urls: '8/8 DLQ',
    metric: '24',
    spark: 'M2 8 L12 11 L22 13 L32 14 L42 13 L52 15',
    lastActive: '3m ago',
    orb: 'from-rose-400 to-pink-600',
  },
];

function useRevealObserver(containerRef: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const targets = Array.from(root.querySelectorAll<HTMLElement>('.hr-reveal'));
    if (typeof IntersectionObserver === 'undefined') {
      targets.forEach((el) => el.classList.add('is-visible'));
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            observer.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.12, rootMargin: '0px 0px -40px 0px' },
    );
    targets.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [containerRef]);
}

function CornerBrackets({ dark = false }: { dark?: boolean }) {
  const color = dark ? 'border-white/20' : 'border-black/20';
  return (
    <>
      <span aria-hidden="true" className={`pointer-events-none absolute top-0 left-0 h-2.5 w-2.5 border-t border-l ${color}`} />
      <span aria-hidden="true" className={`pointer-events-none absolute top-0 right-0 h-2.5 w-2.5 border-t border-r ${color}`} />
      <span aria-hidden="true" className={`pointer-events-none absolute bottom-0 left-0 h-2.5 w-2.5 border-b border-l ${color}`} />
      <span aria-hidden="true" className={`pointer-events-none absolute bottom-0 right-0 h-2.5 w-2.5 border-b border-r ${color}`} />
    </>
  );
}

function TickRuler({ dark = false }: { dark?: boolean }) {
  const tickColor = dark ? 'bg-white/15' : 'bg-black/15';
  return (
    <div aria-hidden="true" className="hidden lg:flex flex-col gap-3 select-none">
      {Array.from({ length: 10 }).map((_, idx) => (
        <div key={idx} className="flex items-center gap-2">
          <span className={`h-px w-3 ${tickColor}`} />
          <span className={`h-px w-3 ${tickColor}`} />
        </div>
      ))}
    </div>
  );
}

function HookRelayMark() {
  return (
    <span className="inline-flex h-6 w-6 items-center justify-center rounded bg-[#e66f1e] text-white shadow-sm">
      <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M7 13a5 5 0 0 1 10 0v5" />
        <path d="M11 13a1.5 1.5 0 0 1 3 0v5" />
      </svg>
    </span>
  );
}

export function LandingPage({ onOpenConsole, hasSession = false }: LandingPageProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  useRevealObserver(rootRef);

  const [activeTabId, setActiveTabId] = useState<PracticeTab['id']>('sse');
  const [benchMode, setBenchMode] = useState<'bench' | 'defaults'>('bench');
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [tickIdx, setTickIdx] = useState(0);

  useEffect(() => {
    const id = window.setInterval(() => {
      setTickIdx((prev) => (prev + 1) % HERO_TRAFFIC.length);
    }, 2400);
    return () => window.clearInterval(id);
  }, []);

  const activeTab = PRACTICE_TABS.find((t) => t.id === activeTabId) ?? PRACTICE_TABS[0];

  return (
    <div ref={rootRef} className="min-h-dvh bg-[#0a0d12] text-[#f3f4f6] selection:bg-[#e66f1e]/30 selection:text-white">
      {/* Sticky Top Navigation */}
      <header className="sticky top-0 z-50 border-b border-white/[0.08] bg-[#0a0d12]/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3.5 sm:px-6">
          <a href="#top" className="flex items-center gap-2.5 text-sm font-semibold tracking-[0.14em] text-white uppercase">
            <HookRelayMark />
            <span>HookRelay</span>
          </a>

          <nav aria-label="Primary" className="hidden md:flex items-center gap-7 text-xs font-medium text-slate-300">
            <a href="#how-it-works" className="transition-colors hover:text-white">How it works</a>
            <a href="#in-practice" className="transition-colors hover:text-white">In practice</a>
            <a href="#security" className="transition-colors hover:text-white">Security</a>
            <a href="#benchmarks" className="transition-colors hover:text-white">Benchmarks</a>
            <a href="#faqs" className="transition-colors hover:text-white">FAQs</a>
          </nav>

          <div className="flex items-center gap-2.5">
            <a
              href="/docs/"
              className="hidden sm:inline-flex items-center rounded-md border border-white/10 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-white/25 hover:text-white"
            >
              API Docs
            </a>
            <button
              type="button"
              onClick={onOpenConsole}
              className="hr-btn-amber inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-semibold"
            >
              <span>{hasSession ? 'Resume Console' : 'Open Console'}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* HERO SECTION */}
      <section id="top" className="relative overflow-hidden bg-[#0a0d12]">
        {/* Vertical hairline grid guides */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 mx-auto max-w-6xl border-x border-white/[0.05]">
          <div className="grid h-full grid-cols-3">
            <div className="border-r border-white/[0.04]" />
            <div className="border-r border-white/[0.04]" />
          </div>
        </div>

        {/* Subtle warm amber horizon glow */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[420px]"
          style={{
            background:
              'radial-gradient(60% 70% at 50% 85%, rgba(230, 111, 30, 0.16) 0%, rgba(10, 13, 18, 0) 70%)',
          }}
        />

        <div className="relative mx-auto max-w-6xl px-4 pt-14 pb-16 sm:px-6 sm:pt-20 sm:pb-20">
          <div className="mx-auto flex max-w-2xl flex-col items-center text-center">
            <a
              href="#benchmarks"
              className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.03] px-3.5 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:border-[#e66f1e]/40 hover:text-white"
            >
              <Sparkles className="h-3 w-3 text-[#e66f1e]" />
              <span className="font-mono text-white">MIT Open Source</span>
              <span className="text-slate-400">Rust · Postgres 16 · Redis 7</span>
              <ChevronRight className="h-3 w-3 text-slate-500" />
            </a>

            <h1 className="mt-6 text-4xl font-semibold tracking-tight text-white sm:text-6xl sm:leading-[1.05]">
              Your webhooks,
              <br />
              delivered in one tx.
            </h1>

            <p className="mt-5 max-w-lg text-sm leading-relaxed text-slate-400 sm:text-base">
              Self-hosted webhook delivery gateway and observability console. Commit events atomically in PostgreSQL,
              block SSRF with DNS pinning, and inspect every attempt live.
            </p>

            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={onOpenConsole}
                className="hr-btn-amber inline-flex cursor-pointer items-center gap-2 rounded-md px-5 py-2.5 text-sm font-semibold"
              >
                <Terminal className="h-4 w-4" />
                <span>{hasSession ? 'Resume Console' : 'Open Console'}</span>
              </button>
              <a
                href="#how-it-works"
                className="inline-flex items-center gap-2 rounded-md border border-white/12 bg-white/[0.03] px-5 py-2.5 text-sm font-medium text-slate-200 transition-colors hover:border-white/25 hover:bg-white/[0.06]"
              >
                See how it works
              </a>
            </div>
          </div>

          {/* Interactive Hero Gateway Radar Card */}
          <div className="mx-auto mt-14 max-w-xl">
            <div className="relative overflow-hidden rounded-xl border border-white/12 bg-[#10141c]/95 shadow-[0_30px_90px_-20px_rgba(0,0,0,0.85)]">
              {/* Window chrome */}
              <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-2.5">
                <div className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                  <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                  <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                </div>
                <span className="font-mono text-[11px] text-slate-400">hookrelay.gateway</span>
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-emerald-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  live
                </span>
              </div>

              <div className="p-4 sm:p-5">
                <div className="flex items-center justify-between font-mono text-[11px] tracking-wider uppercase">
                  <span className="text-slate-400">INGEST</span>
                  <span className="text-[#e66f1e]">POST /v1/events · 202</span>
                </div>

                {/* Concentric Amber Radar */}
                <div className="relative my-3 flex h-28 items-center justify-center overflow-hidden rounded-lg border border-white/[0.06] bg-[#0a0d12]">
                  <span className="hr-radar-ring absolute h-44 w-44 rounded-full border border-[#e66f1e]/15" />
                  <span
                    className="hr-radar-ring absolute h-32 w-32 rounded-full border border-[#e66f1e]/25"
                    style={{ animationDelay: '0.7s' }}
                  />
                  <span
                    className="hr-radar-ring absolute h-20 w-20 rounded-full border border-[#e66f1e]/40 bg-[#e66f1e]/10"
                    style={{ animationDelay: '1.4s' }}
                  />
                  <span className="relative h-5 w-5 rounded-full bg-gradient-to-b from-[#ff9f5a] to-[#d95f14] shadow-[0_0_24px_rgba(230,111,30,0.9)]" />
                </div>

                <div className="mt-4 flex items-center justify-between font-mono text-[11px] tracking-wider uppercase">
                  <span className="text-slate-400">DELIVERIES</span>
                  <span className="text-[#e66f1e]">SSE · /v1/stream</span>
                </div>

                <div className="mt-2.5 space-y-1.5">
                  {HERO_TRAFFIC.slice(0, 3).map((item, idx) => {
                    const active = idx === tickIdx % 3;
                    return (
                      <div
                        key={item.path}
                        className={`flex items-center justify-between rounded-md border px-3 py-2 font-mono text-xs transition-colors duration-300 ${
                          active
                            ? 'border-[#e66f1e]/35 bg-[#e66f1e]/[0.07]'
                            : 'border-white/[0.06] bg-white/[0.02]'
                        }`}
                      >
                        <div className="flex items-center gap-3 truncate">
                          <span className="w-10 text-sky-400">{item.method}</span>
                          <span className="truncate text-slate-200">{item.path}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-4 tabular-nums">
                          <span className={item.tone}>{item.status}</span>
                          <span className="w-12 text-right text-slate-400">{item.latency}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Tech Stack Strip */}
          <div className="mt-14 border-t border-white/[0.06] pt-7">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <span className="font-mono text-[11px] uppercase tracking-wider text-slate-500">
                Built with battle-tested primitives
              </span>
              <div className="flex flex-wrap items-center gap-6 font-mono text-xs font-medium text-slate-400">
                <span className="text-slate-200">Rust · Axum</span>
                <span>PostgreSQL 16</span>
                <span>Redis 7</span>
                <span>React 19</span>
                <span>Standard Webhooks</span>
                <span>Prometheus</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* [ 01 ] THE PROBLEM */}
      <section className="relative border-t border-white/[0.06] bg-[#0a0d12] py-24 sm:py-32">
        <div className="mx-auto max-w-5xl px-4 sm:px-6">
          <div className="hr-reveal relative mx-auto max-w-3xl border border-white/[0.08] px-6 py-16 sm:px-14 sm:py-20">
            {/* Registration squares */}
            <span aria-hidden="true" className="absolute -top-1 -left-1 h-2 w-2 bg-white/70" />
            <span aria-hidden="true" className="absolute -top-1 -right-1 h-2 w-2 bg-white/70" />
            <span aria-hidden="true" className="absolute -bottom-1 -left-1 h-2 w-2 bg-white/70" />
            <span aria-hidden="true" className="absolute -bottom-1 -right-1 h-2 w-2 bg-white/70" />

            <div className="text-center font-mono text-xs tracking-[0.2em] uppercase">
              <span className="text-[#e66f1e]">[ 01 ]</span>{' '}
              <span className="text-slate-300">The Problem</span>
            </div>

            {/* Alert card 1 */}
            <div className="mx-auto mt-10 max-w-sm rounded-lg border border-white/10 bg-[#131823] px-4 py-3 shadow-lg">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-[#e66f1e]/40 bg-[#e66f1e]/15">
                  <span className="h-2 w-2 rounded-xs bg-[#e66f1e]" />
                </span>
                <div>
                  <p className="font-mono text-xs font-medium text-white">Webhook delivery failed</p>
                  <p className="mt-0.5 font-mono text-[11px] text-slate-400">
                    billing · invoice.paid · connection refused
                  </p>
                </div>
              </div>
            </div>

            <div className="my-12 text-center">
              <h2 className="text-2xl font-semibold tracking-tight text-white sm:text-4xl">
                Every team rebuilds the same retry loop.
              </h2>
              <p className="mx-auto mt-4 max-w-md text-base leading-relaxed text-slate-400 sm:text-lg">
                Background jobs that drop events on restart, hammer dead receivers without backoff, or blindly fetch
                internal metadata URLs.
              </p>
            </div>

            {/* Alert card 2 */}
            <div className="mx-auto max-w-sm rounded-lg border border-white/10 bg-[#131823] px-4 py-3 shadow-lg">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-rose-500/40 bg-rose-500/15">
                  <span className="h-2 w-2 rounded-xs bg-rose-400" />
                </span>
                <div>
                  <p className="font-mono text-xs font-medium text-white">&ldquo;Where did that webhook go?&rdquo;</p>
                  <p className="mt-0.5 font-mono text-[11px] text-slate-400">
                    0 attempt logs · 0 SSRF guard · 0 replay
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Architectural Crenellated Transition -> Cream */}
      <div aria-hidden="true" className="hr-crenellated-to-cream" />

      {/* [ 02 ] HOW IT WORKS (Warm Cream) */}
      <section id="how-it-works" className="bg-[#f4efea] py-20 text-[#161514] sm:py-28">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="hr-reveal mx-auto max-w-3xl">
            <div className="flex items-center gap-4 font-mono text-xs tracking-[0.18em] uppercase">
              <span className="text-[#d95f14]">[ 02 ]</span>
              <span className="h-px w-16 bg-black/15" />
              <span className="text-[#5e5a55]">How It Works</span>
            </div>

            <h2 className="mt-5 text-3xl font-semibold tracking-tight text-[#161514] sm:text-5xl sm:leading-[1.08]">
              One Rust binary.
              <br />
              Every route out of it.
            </h2>

            <p className="mt-4 max-w-xl text-sm leading-relaxed text-[#5e5a55] sm:text-base">
              HookRelay persists incoming events and fan-out deliveries in PostgreSQL 16 before returning{' '}
              <code className="rounded bg-black/[0.06] px-1.5 py-0.5 font-mono text-xs">202 Accepted</code>. Async
              workers claim leased rows, pin DNS against SSRF, sign with HMAC-SHA256, and stream attempts live over
              SSE.
            </p>
          </div>

          {/* Animated Architecture Flow Card */}
          <div className="hr-reveal relative mt-12 border border-black/10 bg-[#ebe4dc]/70 p-5 sm:p-8">
            <CornerBrackets />
            <div className="grid items-center gap-6 lg:grid-cols-[1fr_auto_1.1fr_auto_1fr]">
              {/* Left: Producers */}
              <div className="space-y-3">
                <div className="font-mono text-[11px] tracking-[0.16em] text-[#5e5a55] uppercase">Producers</div>
                {[
                  { name: 'Billing API', meta: 'POST /v1/events' },
                  { name: 'Order Service', meta: 'Idempotency-Key' },
                  { name: 'Auth Worker', meta: 'Bearer hrk_...' },
                  { name: 'Bench CLI', meta: '8,281 req/s' },
                ].map((src) => (
                  <div
                    key={src.name}
                    className="flex items-center justify-between rounded border border-black/10 bg-[#faf7f4] px-3.5 py-2.5 text-xs shadow-2xs"
                  >
                    <span className="font-medium text-[#161514]">{src.name}</span>
                    <span className="font-mono text-[11px] text-[#5e5a55]">{src.meta}</span>
                  </div>
                ))}
              </div>

              {/* Animated Flow Arrow 1 */}
              <div className="hidden lg:flex items-center justify-center">
                <svg width="64" height="24" viewBox="0 0 64 24" fill="none">
                  <line x1="0" y1="12" x2="60" y2="12" stroke="#d95f14" strokeWidth="1.5" className="hr-flow-line" />
                  <circle cx="58" cy="12" r="3" fill="#d95f14" />
                </svg>
              </div>

              {/* Center: HookRelay Core */}
              <div className="relative overflow-hidden rounded-lg border border-[#d95f14]/30 bg-gradient-to-br from-[#e7d6c7] via-[#d9c8be] to-[#e9c8ae] p-6 text-center shadow-sm">
                <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-md bg-[#161514] text-white">
                  <HookRelayMark />
                </div>
                <div className="mt-3 font-mono text-xs font-semibold tracking-[0.2em] text-[#161514] uppercase">
                  HookRelay
                </div>
                <div className="mt-4 space-y-2 text-left font-mono text-[11px]">
                  <div className="rounded bg-[#161514]/10 px-3 py-1.5 text-[#161514]">1. Single-tx Postgres Fan-out</div>
                  <div className="rounded bg-[#161514]/10 px-3 py-1.5 text-[#161514]">2. Redis Wakeup + RateLimit</div>
                  <div className="rounded bg-[#161514]/10 px-3 py-1.5 text-[#161514]">3. SSRF DNS Pin + HMAC Sign</div>
                  <div className="rounded bg-[#161514]/10 px-3 py-1.5 text-[#161514]">4. Circuit Breaker + SSE Hub</div>
                </div>
              </div>

              {/* Animated Flow Arrow 2 */}
              <div className="hidden lg:flex items-center justify-center">
                <svg width="64" height="24" viewBox="0 0 64 24" fill="none">
                  <line x1="0" y1="12" x2="60" y2="12" stroke="#d95f14" strokeWidth="1.5" className="hr-flow-line" />
                  <circle cx="58" cy="12" r="3" fill="#d95f14" />
                </svg>
              </div>

              {/* Right: Destinations */}
              <div className="space-y-3">
                <div className="font-mono text-[11px] tracking-[0.16em] text-[#5e5a55] uppercase">Receivers & UI</div>
                {[
                  { name: 'orders.endpoint', meta: '200 OK · 18 ms', highlight: true },
                  { name: 'fulfillment.svc', meta: 'Retry + Full Jitter', highlight: false },
                  { name: 'Console (:3000)', meta: 'Live fetch() SSE', highlight: false },
                  { name: 'Grafana (:3001)', meta: 'Prometheus /metrics', highlight: false },
                ].map((dst) => (
                  <div
                    key={dst.name}
                    className={`rounded border px-3.5 py-2.5 text-xs ${
                      dst.highlight
                        ? 'border-[#d95f14] bg-[#faf7f4]'
                        : 'border-black/10 bg-[#faf7f4]/85'
                    }`}
                  >
                    <div className="font-medium text-[#161514]">{dst.name}</div>
                    <div className="mt-0.5 font-mono text-[11px] text-[#5e5a55]">{dst.meta}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* [ 03 ] IN PRACTICE */}
      <section id="in-practice" className="border-t border-black/[0.08] bg-[#f4efea] py-20 text-[#161514] sm:py-28">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="flex items-start gap-8">
            <div className="pt-20">
              <TickRuler />
            </div>

            <div className="min-w-0 flex-1">
              <div className="hr-reveal">
                <div className="flex items-center gap-4 font-mono text-xs tracking-[0.18em] uppercase">
                  <span className="text-[#d95f14]">[ 03 ]</span>
                  <span className="h-px w-16 bg-black/15" />
                  <span className="text-[#5e5a55]">In Practice</span>
                </div>
                <h2 className="mt-5 text-3xl font-semibold tracking-tight sm:text-5xl">
                  Four guarantees, one console.
                </h2>
              </div>

              {/* Interactive Tabs */}
              <div role="tablist" aria-label="HookRelay capabilities" className="mt-8 flex flex-wrap gap-2">
                {PRACTICE_TABS.map((tab) => {
                  const selected = tab.id === activeTab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setActiveTabId(tab.id)}
                      className={`cursor-pointer rounded border px-3.5 py-1.5 text-xs font-medium transition-all duration-150 ${
                        selected
                          ? 'border-[#d95f14] bg-[#e66f1e] text-white shadow-xs'
                          : 'border-black/12 bg-[#faf7f4] text-[#5e5a55] hover:border-black/25 hover:text-[#161514]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {/* Embedded Dark Inspector Card */}
              <div className="relative mt-6 border border-black/10 bg-[#0d1117] text-slate-200 shadow-xl">
                <div className="grid md:grid-cols-[210px_1fr]">
                  {/* Sidebar */}
                  <div className="border-b border-white/[0.08] p-4 md:border-r md:border-b-0">
                    <div className="font-mono text-[10px] tracking-[0.18em] text-slate-500 uppercase">
                      {activeTab.sidebarTitle}
                    </div>
                    <div className="mt-3 space-y-1 font-mono text-xs">
                      <div className="flex items-center justify-between rounded bg-white/10 px-2.5 py-1.5 text-white">
                        <span>demo-orders</span>
                        <span className="text-slate-400">:9000</span>
                      </div>
                      <div className="flex items-center justify-between px-2.5 py-1.5 text-slate-400">
                        <span>demo-fulfill</span>
                        <span>:9000</span>
                      </div>
                      <div className="flex items-center justify-between px-2.5 py-1.5 text-slate-400">
                        <span>demo-legacy</span>
                        <span>:9000</span>
                      </div>
                    </div>

                    <div className="mt-6 border-t border-white/[0.08] pt-4 font-mono text-[10px] tracking-[0.18em] text-slate-500 uppercase">
                      TENANT STATS
                    </div>
                    <div className="mt-2 space-y-1.5 font-mono text-xs text-slate-400">
                      <div className="flex justify-between">
                        <span>Succeeded</span>
                        <span className="text-emerald-400 tabular-nums">142</span>
                      </div>
                      <div className="flex justify-between">
                        <span>Retrying</span>
                        <span className="text-amber-400 tabular-nums">3</span>
                      </div>
                      <div className="flex justify-between">
                        <span>Dead / Blocked</span>
                        <span className="text-rose-400 tabular-nums">2</span>
                      </div>
                    </div>
                  </div>

                  {/* Traffic & JSON */}
                  <div className="p-4 sm:p-6">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
                      <span className="tracking-[0.16em] text-slate-400 uppercase">Inspect Traffic</span>
                      <span className="text-[#e66f1e]">{activeTab.endpointHost}</span>
                    </div>

                    <div className="mt-4 space-y-2">
                      {activeTab.rows.map((row) => (
                        <div
                          key={row.path}
                          className="flex items-center justify-between gap-3 rounded border border-white/[0.07] bg-white/[0.03] px-3 py-2 font-mono text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            <span className="w-11 shrink-0 text-sky-400">{row.method}</span>
                            <span className="truncate text-slate-200">{row.path}</span>
                          </div>
                          <div className="flex shrink-0 items-center gap-4 tabular-nums">
                            <span
                              className={
                                row.statusTone === 'ok'
                                  ? 'text-emerald-400'
                                  : row.statusTone === 'warn'
                                    ? 'text-amber-400'
                                    : 'text-rose-400'
                              }
                            >
                              {row.status}
                            </span>
                            <span className="w-14 text-right text-slate-400">{row.latency}</span>
                          </div>
                        </div>
                      ))}
                    </div>

                    <pre className="mt-4 overflow-x-auto rounded border border-white/[0.07] bg-[#080b10] p-4 font-mono text-xs leading-relaxed text-emerald-300">
                      <code>{activeTab.payload}</code>
                    </pre>
                  </div>
                </div>
              </div>

              {/* 3 Feature Columns */}
              <div className="mt-8 grid gap-6 sm:grid-cols-3">
                {activeTab.highlights.map((item) => (
                  <div key={item.title} className="border-t border-black/10 pt-4">
                    <h3 className="text-sm font-semibold text-[#161514]">{item.title}</h3>
                    <p className="mt-1.5 text-xs leading-relaxed text-[#5e5a55]">{item.body}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* [ 04 ] SECURITY & ISOLATION */}
      <section id="security" className="border-t border-black/[0.08] bg-[#f4efea] py-20 text-[#161514] sm:py-28">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="hr-reveal grid gap-8 md:grid-cols-2 md:items-end">
            <div>
              <div className="flex items-center gap-4 font-mono text-xs tracking-[0.18em] uppercase">
                <span className="text-[#d95f14]">[ 04 ]</span>
                <span className="h-px w-16 bg-black/15" />
                <span className="text-[#5e5a55]">Security & Tenancy</span>
              </div>
              <h2 className="mt-5 text-3xl font-semibold tracking-tight sm:text-5xl sm:leading-[1.08]">
                Built for multi-tenant
                <br />
                production.
              </h2>
            </div>
            <div>
              <p className="max-w-md text-sm leading-relaxed text-[#5e5a55]">
                Constant-time SHA-256 <code className="font-mono text-xs">hrk_</code> bearer keys, strict cross-tenant{' '}
                <code className="font-mono text-xs">404</code> isolation, single-resolve DNS pinning, and Prometheus
                observability out of the box.
              </p>
              <button
                type="button"
                onClick={onOpenConsole}
                className="hr-btn-amber mt-5 inline-flex cursor-pointer items-center gap-2 rounded px-4 py-2 text-xs font-semibold"
              >
                <span>Inspect live console</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* 6 Security Cards */}
          <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[
              { icon: ShieldAlert, title: 'SSRF DNS Pinning', desc: 'Blocks metadata, private, CGNAT & rebinding at send-time' },
              { icon: Zap, title: 'Circuit Breakers', desc: 'Atomic half_open probes stored in Postgres FOR UPDATE' },
              { icon: FileCheck2, title: 'HMAC-SHA256', desc: 'Standard Webhooks signing with overlap secret rotation' },
              { icon: KeyRound, title: 'hrk_ API Keys', desc: 'SHA-256 hashed keys with subtle::ConstantTimeEq' },
              { icon: Lock, title: '404 Isolation', desc: 'Cross-tenant lookups always return 404, never 403' },
              { icon: Activity, title: 'Observability', desc: 'Prometheus /metrics + pre-provisioned Grafana dashboard' },
            ].map((card) => {
              const Icon = card.icon;
              return (
                <div key={card.title} className="relative border border-black/10 bg-[#faf7f4]/70 p-6">
                  <CornerBrackets />
                  <Icon className="h-5 w-5 text-[#e66f1e]" />
                  <h3 className="mt-6 font-mono text-base font-medium text-[#161514]">{card.title}</h3>
                  <p className="mt-1 text-xs leading-relaxed text-[#5e5a55]">{card.desc}</p>
                </div>
              );
            })}
          </div>

          {/* Embedded Dark Endpoints Table */}
          <div className="hr-reveal mt-10 overflow-hidden rounded-lg border border-black/15 bg-[#0e1218] text-slate-200 shadow-xl">
            <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-3.5 font-mono text-xs">
              <span>
                ENDPOINTS · <strong className="text-white">4</strong>
                <span className="text-slate-500">/4</span>
              </span>
              <span className="text-[#e66f1e]">tenant: demo</span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-white/[0.06] font-mono text-[10px] tracking-wider text-slate-500 uppercase">
                    <th className="px-5 py-3">Endpoint</th>
                    <th className="px-5 py-3">Circuit / State</th>
                    <th className="px-5 py-3">Last Result</th>
                    <th className="px-5 py-3">Throughput</th>
                    <th className="px-5 py-3">Last Attempt</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {ENDPOINT_ROWS.map((row) => (
                    <tr key={row.name} className="transition-colors hover:bg-white/[0.02]">
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-3">
                          <span className={`h-6 w-6 rounded-full bg-gradient-to-br ${row.orb}`} />
                          <span className="font-mono font-medium text-white">{row.name}</span>
                        </div>
                      </td>
                      <td className="px-5 py-3.5">
                        <span className={`inline-block rounded border px-2 py-0.5 font-mono text-[10px] ${row.roleTone}`}>
                          {row.role}
                        </span>
                      </td>
                      <td className="px-5 py-3.5 font-mono text-slate-300">{row.urls}</td>
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-3">
                          <svg width="54" height="18" viewBox="0 0 54 18" fill="none">
                            <path d={row.spark} stroke="#e66f1e" strokeWidth="1.5" strokeLinecap="round" />
                          </svg>
                          <span className="font-mono text-slate-300 tabular-nums">{row.metric}</span>
                        </div>
                      </td>
                      <td className="px-5 py-3.5 font-mono text-slate-400">{row.lastActive}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      {/* [ 05 ] BENCHMARKS & GUARANTEES */}
      <section id="benchmarks" className="border-t border-black/[0.08] bg-[#f4efea] py-20 text-[#161514] sm:py-28">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="hr-reveal">
            <div className="flex items-center gap-4 font-mono text-xs tracking-[0.18em] uppercase">
              <span className="text-[#d95f14]">[ 05 ]</span>
              <span className="h-px w-16 bg-black/15" />
              <span className="text-[#5e5a55]">Benchmarks & Guarantees</span>
            </div>
            <h2 className="mt-5 text-3xl font-semibold tracking-tight sm:text-5xl sm:leading-[1.08]">
              Zero silent loss.
              <br />
              Measured locally.
            </h2>

            <div className="mt-6 flex flex-wrap items-center justify-between gap-4">
              <p className="text-sm text-[#5e5a55]">
                Verified with <code className="font-mono text-xs">tools/bench</code> on a single host.
              </p>
              <div className="inline-flex rounded border border-black/12 bg-[#ebe4dc] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setBenchMode('bench')}
                  className={`cursor-pointer rounded px-3 py-1 font-medium transition-colors ${
                    benchMode === 'bench' ? 'bg-[#faf7f4] text-[#161514] shadow-2xs' : 'text-[#5e5a55]'
                  }`}
                >
                  Measured Medians
                </button>
                <button
                  type="button"
                  onClick={() => setBenchMode('defaults')}
                  className={`cursor-pointer rounded px-3 py-1 font-medium transition-colors ${
                    benchMode === 'defaults' ? 'bg-[#faf7f4] text-[#161514] shadow-2xs' : 'text-[#5e5a55]'
                  }`}
                >
                  Production Defaults
                </button>
              </div>
            </div>
          </div>

          {/* 3 Highlight Cards (Center Dark) */}
          <div className="mt-10 grid gap-5 lg:grid-cols-3">
            {/* Left Cream */}
            <div className="relative flex flex-col justify-between border border-black/10 bg-[#faf7f4]/70 p-7">
              <CornerBrackets />
              <div>
                <div className="font-mono text-xs tracking-[0.16em] text-[#d95f14] uppercase">Ingest Path</div>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="text-4xl font-semibold tracking-tight tabular-nums">
                    {benchMode === 'bench' ? '8,281' : '100'}
                  </span>
                  <span className="font-mono text-xs text-[#5e5a55]">
                    {benchMode === 'bench' ? 'req/s' : 'req/s/key'}
                  </span>
                </div>
                <p className="mt-2 text-xs text-[#5e5a55]">
                  {benchMode === 'bench' ? '5.92 ms p99 · 1.57 ms p50' : 'Fixed-window Redis rate limit'}
                </p>
                <button
                  type="button"
                  onClick={onOpenConsole}
                  className="mt-6 w-full cursor-pointer rounded border border-black/15 bg-white py-2 text-xs font-medium text-[#161514] transition-colors hover:bg-black/[0.03]"
                >
                  Open Console
                </button>
              </div>
              <ul className="mt-7 space-y-2.5 border-t border-black/10 pt-5 text-xs text-[#5e5a55]">
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#d95f14]" /> Single Postgres transaction</li>
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#d95f14]" /> Idempotency-Key replay</li>
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#d95f14]" /> 409 conflict detection</li>
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#d95f14]" /> 256 KB JSON payload cap</li>
              </ul>
            </div>

            {/* Center Dark Highlighted */}
            <div className="relative flex flex-col justify-between border border-[#e66f1e]/50 bg-[#0b0f17] p-7 text-white shadow-2xl">
              <CornerBrackets dark />
              <div>
                <div className="flex items-center justify-between font-mono text-xs tracking-[0.16em] uppercase">
                  <span className="text-white">Delivery Engine</span>
                  <span className="text-[#e66f1e]">[ Verified ]</span>
                </div>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="text-4xl font-semibold tracking-tight text-[#e66f1e] tabular-nums">
                    {benchMode === 'bench' ? '834.8' : '16x'}
                  </span>
                  <span className="font-mono text-xs text-slate-400">
                    {benchMode === 'bench' ? 'deliveries/s' : 'workers'}
                  </span>
                </div>
                <p className="mt-2 text-xs text-slate-400">
                  {benchMode === 'bench' ? '0 lost under 30% chaos failures (5.54 s)' : '60s lease · full jitter retries'}
                </p>
                <button
                  type="button"
                  onClick={onOpenConsole}
                  className="hr-btn-amber mt-6 w-full cursor-pointer rounded py-2 text-xs font-semibold"
                >
                  Launch Live Console
                </button>
              </div>
              <ul className="mt-7 space-y-2.5 border-t border-white/10 pt-5 text-xs text-slate-300">
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#e66f1e]" /> At-least-once Postgres queue</li>
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#e66f1e]" /> Respects 429/503 Retry-After</li>
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#e66f1e]" /> Single & bulk DLQ replay</li>
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#e66f1e]" /> Zero loss on Redis outage</li>
              </ul>
            </div>

            {/* Right Cream */}
            <div className="relative flex flex-col justify-between border border-black/10 bg-[#faf7f4]/70 p-7">
              <CornerBrackets />
              <div>
                <div className="font-mono text-xs tracking-[0.16em] text-[#d95f14] uppercase">Self-Hosted</div>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="text-4xl font-semibold tracking-tight tabular-nums">$0</span>
                  <span className="font-mono text-xs text-[#5e5a55]">/forever</span>
                </div>
                <p className="mt-2 text-xs text-[#5e5a55]">MIT License · Run on your own infra</p>
                <a
                  href="https://github.com/saswatdutta1310/HookRelay"
                  target="_blank"
                  rel="noreferrer"
                  className="mt-6 block w-full rounded border border-black/15 bg-white py-2 text-center text-xs font-medium text-[#161514] transition-colors hover:bg-black/[0.03]"
                >
                  View on GitHub
                </a>
              </div>
              <ul className="mt-7 space-y-2.5 border-t border-black/10 pt-5 text-xs text-[#5e5a55]">
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#d95f14]" /> Docker Compose + non-root</li>
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#d95f14]" /> OpenAPI 3.1 + Swagger UI</li>
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#d95f14]" /> Prometheus + Grafana</li>
                <li className="flex items-center gap-2"><span className="h-1.5 w-1.5 bg-[#d95f14]" /> Built-in chaos receiver</li>
              </ul>
            </div>
          </div>

          {/* Bottom One-Command Bar */}
          <div className="relative mt-5 flex flex-wrap items-center justify-between gap-4 border border-black/10 bg-[#faf7f4]/80 px-6 py-4">
            <CornerBrackets />
            <div>
              <div className="font-mono text-xs tracking-[0.16em] text-[#d95f14] uppercase">One-Command Demo</div>
              <p className="mt-0.5 text-xs text-[#5e5a55]">
                Run <code className="font-mono text-[#161514]">make demo</code> to seed endpoints, retries, dead letters & open circuits.
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenConsole}
              className="cursor-pointer rounded border border-black/15 bg-white px-4 py-2 text-xs font-medium text-[#161514] transition-colors hover:bg-black/[0.04]"
            >
              Open Console
            </button>
          </div>
        </div>
      </section>

      {/* [ 06 ] FAQS */}
      <section id="faqs" className="border-t border-black/[0.08] bg-[#f4efea] py-20 text-[#161514] sm:py-28">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="flex items-start gap-8">
            <div className="pt-24">
              <TickRuler />
            </div>

            <div className="min-w-0 flex-1">
              <div className="hr-reveal">
                <div className="flex items-center gap-4 font-mono text-xs tracking-[0.18em] uppercase">
                  <span className="text-[#d95f14]">[ 06 ]</span>
                  <span className="h-px w-16 bg-black/15" />
                  <span className="text-[#5e5a55]">FAQs</span>
                </div>
                <h2 className="mt-5 text-3xl font-semibold tracking-tight sm:text-5xl">
                  Frequently
                  <br />
                  asked questions.
                </h2>
              </div>

              <div className="mt-10 divide-y divide-black/10 border-y border-black/10">
                {FAQS.map((item, idx) => {
                  const isOpen = openFaq === idx;
                  return (
                    <div key={item.q} className="py-4">
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => setOpenFaq(isOpen ? null : idx)}
                        className="flex w-full cursor-pointer items-center justify-between gap-4 py-1 text-left text-sm font-medium text-[#161514] sm:text-base"
                      >
                        <span>{item.q}</span>
                        {isOpen ? (
                          <X className="h-4 w-4 shrink-0 text-[#5e5a55]" />
                        ) : (
                          <Plus className="h-4 w-4 shrink-0 text-[#5e5a55]" />
                        )}
                      </button>
                      <div className="hr-accordion-body" data-open={isOpen ? 'true' : 'false'}>
                        <div className="hr-accordion-inner">
                          <p className="pt-2 pb-1 text-xs leading-relaxed text-[#5e5a55] sm:text-sm">{item.a}</p>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Architectural Crenellated Transition -> Dark */}
      <div aria-hidden="true" className="hr-crenellated-to-dark" />

      {/* [ 07 ] ARCHITECTURE INTERNALS */}
      <section className="bg-[#0a0d12] py-20 text-white sm:py-28">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="hr-reveal mx-auto max-w-2xl text-center">
            <div className="flex items-center justify-center gap-4 font-mono text-xs tracking-[0.18em] uppercase">
              <span className="text-[#e66f1e]">[ 07 ]</span>
              <span className="h-px w-12 bg-white/15" />
              <span className="text-slate-300">Under The Hood</span>
            </div>
            <h2 className="mt-5 text-3xl font-semibold tracking-tight sm:text-5xl">
              What engineers get out of the box.
            </h2>
          </div>

          <div className="mt-14 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {[
              {
                quote: 'Commits the event row and all matched delivery rows in a single PostgreSQL transaction before returning 202.',
                name: 'POST /v1/events',
                tag: 'services/events.rs',
                orb: 'from-rose-400 to-orange-500',
              },
              {
                quote: 'Resolves DNS once, checks 15 IP classification ranges, and pins the validated SocketAddr directly in reqwest.',
                name: 'SsrfDnsResolver',
                tag: 'services/ssrf.rs',
                orb: 'from-violet-400 to-indigo-600',
              },
              {
                quote: 'Tracks consecutive failures in Postgres FOR UPDATE and claims exactly one atomic half_open probe across workers.',
                name: 'Circuit Breaker',
                tag: 'services/circuit.rs',
                orb: 'from-cyan-400 to-teal-600',
              },
              {
                quote: 'Signs exact payload bytes with whsec_ HMAC-SHA256 and supports overlap windows for zero-downtime secret rotation.',
                name: 'Standard Webhooks',
                tag: 'services/signing.rs',
                orb: 'from-emerald-400 to-green-600',
              },
              {
                quote: 'Streams live delivery transitions via fetch() SSE with Authorization: Bearer and bounded resync recovery.',
                name: 'SseHub + Console',
                tag: 'services/sse.rs',
                orb: 'from-amber-400 to-yellow-600',
              },
              {
                quote: 'Exposes low-cardinality Prometheus metrics and OpenAPI 3.1 Swagger UI at /docs/ with zero external SaaS.',
                name: 'Metrics & OpenAPI',
                tag: 'services/metrics.rs',
                orb: 'from-sky-400 to-blue-600',
              },
            ].map((item) => (
              <div key={item.name} className="relative border border-white/10 bg-[#0d1119] p-6">
                <CornerBrackets dark />
                <p className="text-xs leading-relaxed text-slate-300 sm:text-sm">&ldquo;{item.quote}&rdquo;</p>
                <div className="mt-6 flex items-center gap-3">
                  <span className={`h-7 w-7 rounded-full bg-gradient-to-br ${item.orb}`} />
                  <div>
                    <div className="font-mono text-xs font-semibold text-white">{item.name}</div>
                    <div className="font-mono text-[11px] text-slate-500">{item.tag}</div>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Bottom Mesh CTA Card */}
          <div className="hr-reveal hr-mesh-cta mt-20 overflow-hidden rounded-xl border border-white/15 p-8 sm:p-14">
            <div className="font-mono text-[11px] tracking-[0.2em] text-slate-300 uppercase">
              MIT LICENSED · ONE-COMMAND DOCKER COMPOSE.
            </div>
            <div className="mt-14 flex flex-col justify-between gap-8 lg:flex-row lg:items-end">
              <h2 className="text-3xl font-semibold tracking-tight text-white sm:text-5xl sm:leading-[1.06]">
                Bring your webhooks
                <br />
                into focus.
              </h2>
              <div className="space-y-4">
                <p className="max-w-xs text-sm text-slate-300">
                  Zero silent loss, safe egress, and live attempt timelines in under 60 seconds.
                </p>
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={onOpenConsole}
                    className="hr-btn-amber inline-flex cursor-pointer items-center gap-2 rounded px-5 py-2.5 text-xs font-semibold"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{hasSession ? 'Resume Console' : 'Open Console'}</span>
                  </button>
                  <a
                    href="/docs/"
                    className="inline-flex items-center rounded border border-white/20 bg-white/[0.06] px-5 py-2.5 text-xs font-medium text-white transition-colors hover:bg-white/[0.12]"
                  >
                    Explore API Docs
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-white/[0.08] bg-[#0a0d12] py-14 text-slate-400">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="grid gap-10 md:grid-cols-[1.2fr_2fr]">
            <div className="flex flex-col justify-between gap-8">
              <div>
                <div className="flex items-center gap-2.5 text-sm font-semibold tracking-[0.14em] text-white uppercase">
                  <HookRelayMark />
                  <span>HookRelay</span>
                </div>
                <p className="mt-3 max-w-xs text-xs leading-relaxed text-slate-400">
                  Self-hosted webhook delivery gateway and observability console in Rust, PostgreSQL 16, Redis 7, and
                  React.
                </p>
              </div>
              <div className="font-mono text-xs text-slate-500">
                © 2026 HookRelay · MIT License
              </div>
            </div>

            <div className="relative grid grid-cols-3 gap-6 border border-white/[0.08] p-6 font-mono text-xs">
              <CornerBrackets dark />
              <div>
                <div className="text-[10px] tracking-[0.18em] text-slate-500 uppercase">Product</div>
                <ul className="mt-3 space-y-2 text-slate-300">
                  <li>
                    <button type="button" onClick={onOpenConsole} className="cursor-pointer hover:text-white">
                      Console
                    </button>
                  </li>
                  <li><a href="#how-it-works" className="hover:text-white">How it works</a></li>
                  <li><a href="#in-practice" className="hover:text-white">In practice</a></li>
                  <li><a href="#security" className="hover:text-white">Security</a></li>
                  <li><a href="#benchmarks" className="hover:text-white">Benchmarks</a></li>
                </ul>
              </div>
              <div>
                <div className="text-[10px] tracking-[0.18em] text-slate-500 uppercase">Resources</div>
                <ul className="mt-3 space-y-2 text-slate-300">
                  <li><a href="/docs/" className="hover:text-white">OpenAPI Docs</a></li>
                  <li><a href="/openapi.json" className="hover:text-white">openapi.json</a></li>
                  <li><a href="/healthz" className="hover:text-white">Healthcheck</a></li>
                  <li><a href="#faqs" className="hover:text-white">FAQs</a></li>
                </ul>
              </div>
              <div>
                <div className="text-[10px] tracking-[0.18em] text-slate-500 uppercase">Project</div>
                <ul className="mt-3 space-y-2 text-slate-300">
                  <li>
                    <a href="https://github.com/saswatdutta1310/HookRelay" target="_blank" rel="noreferrer" className="hover:text-white">
                      GitHub
                    </a>
                  </li>
                  <li>
                    <a href="https://github.com/saswatdutta1310/HookRelay/releases/tag/v0.1.0" target="_blank" rel="noreferrer" className="hover:text-white">
                      Releases (v0.1.0)
                    </a>
                  </li>
                  <li>
                    <a href="https://github.com/saswatdutta1310/HookRelay/blob/main/SECURITY.md" target="_blank" rel="noreferrer" className="hover:text-white">
                      Security Policy
                    </a>
                  </li>
                  <li>
                    <a href="https://github.com/saswatdutta1310/HookRelay/blob/main/LICENSE" target="_blank" rel="noreferrer" className="hover:text-white">
                      MIT License
                    </a>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
