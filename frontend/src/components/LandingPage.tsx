import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCheck2,
  KeyRound,
  Lock,
  Menu,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
  Zap,
} from 'lucide-react';
import { DocsDrawer } from './DocsDrawer';

export interface LandingPageProps {
  onOpenConsole: () => void;
  hasSession?: boolean;
}

interface TrafficRow {
  method: string;
  path: string;
  status: number;
  latency: string;
  statusTone: 'ok' | 'err' | 'warn';
  payload: string;
}

interface PracticeTab {
  id: 'sse' | 'ssrf' | 'circuit' | 'signing';
  label: string;
  endpointHost: string;
  sidebarTitle: string;
  sidebarItems: Array<{ name: string; port: string }>;
  rows: TrafficRow[];
  highlights: Array<{ title: string; body: string }>;
}

const PRACTICE_TABS: PracticeTab[] = [
  {
    id: 'sse',
    label: 'Live SSE & Replay',
    endpointHost: 'hookrelay.local/v1/stream',
    sidebarTitle: 'ENDPOINTS',
    sidebarItems: [
      { name: 'demo-orders', port: ':9000' },
      { name: 'demo-fulfill', port: ':9000' },
      { name: 'demo-legacy', port: ':9000' },
    ],
    rows: [
      {
        method: 'POST',
        path: '/r/demo-orders · order.created',
        status: 200,
        latency: '18 ms',
        statusTone: 'ok',
        payload: `{
  "delivery_id": "del_0194b8c2",
  "event_type": "order.created",
  "attempt_no": 1,
  "error_class": "none",
  "duration_ms": 18
}`,
      },
      {
        method: 'POST',
        path: '/r/demo-fulfill · retry #2',
        status: 200,
        latency: '24 ms',
        statusTone: 'ok',
        payload: `{
  "delivery_id": "del_0194b8c9",
  "event_type": "fulfillment.shipped",
  "attempt_no": 2,
  "previous_status": 503,
  "duration_ms": 24
}`,
      },
      {
        method: 'POST',
        path: '/r/demo-legacy · invoice.overdue',
        status: 503,
        latency: '42 ms',
        statusTone: 'err',
        payload: `{
  "delivery_id": "del_0194b8d1",
  "state": "dead",
  "attempt_count": 8,
  "error_class": "http_5xx",
  "replayable": true
}`,
      },
    ],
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
    sidebarItems: [
      { name: 'aws-metadata', port: '169.254' },
      { name: 'loopback-v4', port: '127.0.0' },
      { name: 'allowlisted', port: 'receiver' },
    ],
    rows: [
      {
        method: 'CHK',
        path: 'http://169.254.169.254/latest/meta',
        status: 422,
        latency: '1 ms',
        statusTone: 'err',
        payload: `{
  "allowed": false,
  "category": "cloud_metadata",
  "resolved": [{ "ip": "169.254.169.254", "allowed": false }],
  "reason": "Blocked link-local / cloud metadata range"
}`,
      },
      {
        method: 'CHK',
        path: 'http://127.0.0.1:8080/v1/events',
        status: 422,
        latency: '1 ms',
        statusTone: 'err',
        payload: `{
  "allowed": false,
  "category": "loopback",
  "resolved": [{ "ip": "127.0.0.1", "allowed": false }],
  "reason": "Blocked loopback range (ALLOW_PRIVATE_TARGETS=false)"
}`,
      },
      {
        method: 'CHK',
        path: 'http://receiver:9000/r/demo',
        status: 200,
        latency: '2 ms',
        statusTone: 'ok',
        payload: `{
  "allowed": true,
  "category": "public",
  "ssrf_allow_hosts_match": "receiver",
  "dns_pinned": true
}`,
      },
    ],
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
    sidebarItems: [
      { name: 'closed -> open', port: '5 fails' },
      { name: 'open (held)', port: '0 burn' },
      { name: 'half_open', port: '1 probe' },
    ],
    rows: [
      {
        method: 'TRY',
        path: 'consecutive_failures = 5 -> OPEN',
        status: 503,
        latency: '31 ms',
        statusTone: 'err',
        payload: `{
  "circuit_state": "open",
  "consecutive_failures": 5,
  "open_window_secs": 60,
  "held_deliveries": 14
}`,
      },
      {
        method: 'HOLD',
        path: 'deliveries held (0 attempts burned)',
        status: 423,
        latency: '0 ms',
        statusTone: 'warn',
        payload: `{
  "delivery_id": "del_0194b8e4",
  "state": "pending",
  "attempt_count": 0,
  "held_reason": "circuit_open_until_elapsed"
}`,
      },
      {
        method: 'PROBE',
        path: 'half_open atomic single probe',
        status: 200,
        latency: '19 ms',
        statusTone: 'ok',
        payload: `{
  "circuit_state": "closed",
  "circuit_probe_in_flight": false,
  "probe_status": 200,
  "resumed_deliveries": 14
}`,
      },
    ],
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
    sidebarItems: [
      { name: 'primary whsec_', port: 'active' },
      { name: 'overlap window', port: 'dual v1' },
      { name: 'webcrypto test', port: 'client' },
    ],
    rows: [
      {
        method: 'SIGN',
        path: 'webhook-id: evt_0194b8c2',
        status: 200,
        latency: '0.1 ms',
        statusTone: 'ok',
        payload: `{
  "webhook_id": "evt_0194b8c2",
  "webhook_timestamp": 1765820400,
  "signed_content": "evt_0194b8c2.1765820400.{\\"order_id\\":\\"ord_991\\"}"
}`,
      },
      {
        method: 'HDR',
        path: 'webhook-signature: v1,g0hM9Ss... v1,k9pL2...',
        status: 200,
        latency: '0.1 ms',
        statusTone: 'ok',
        payload: `{
  "signatures": ["v1,g0hM9SsE+OTPJTGt/...", "v1,k9pL2xQ..."],
  "overlap_window_secs": 3600,
  "zero_downtime_rotation": true
}`,
      },
      {
        method: 'VRFY',
        path: 'Web Crypto HMAC-SHA256 match',
        status: 200,
        latency: '1 ms',
        statusTone: 'ok',
        payload: `{
  "verified": true,
  "matched_signature_index": 0,
  "timestamp_delta_secs": 2,
  "tolerance_secs": 300
}`,
      },
    ],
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

const ARCH_ROUTES = [
  {
    id: 'billing',
    producer: 'Billing API',
    producerMeta: 'POST /v1/events',
    coreStep: '1. Single-tx Postgres Fan-out',
    receiver: 'orders.endpoint',
    receiverMeta: '200 OK · 18 ms',
    trace: 'POST /v1/events commits evt_0194b8c2 + delivery row in 1 Postgres tx -> 202 Accepted in 1.6 ms.',
  },
  {
    id: 'orders',
    producer: 'Order Service',
    producerMeta: 'Idempotency-Key',
    coreStep: '2. Redis Wakeup + RateLimit',
    receiver: 'fulfillment.svc',
    receiverMeta: 'Retry + Full Jitter',
    trace: 'Duplicate Idempotency-Key returns 200 Idempotent-Replayed: true; mismatched payload returns 409.',
  },
  {
    id: 'auth',
    producer: 'Auth Worker',
    producerMeta: 'Bearer hrk_...',
    coreStep: '3. SSRF DNS Pin + HMAC Sign',
    receiver: 'Console (:3000)',
    receiverMeta: 'Live fetch() SSE',
    trace: 'SsrfDnsResolver pins validated IP, signs exact body with whsec_, and streams attempt via SSE.',
  },
  {
    id: 'bench',
    producer: 'Bench CLI',
    producerMeta: '8,281 req/s',
    coreStep: '4. Circuit Breaker + SSE Hub',
    receiver: 'Grafana (:3001)',
    receiverMeta: 'Prometheus /metrics',
    trace: '16 concurrent workers sustain 834.8 deliveries/s E2E with 0 lost under 30% chaos failures.',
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

const INITIAL_HERO_TRAFFIC = [
  { id: '1', method: 'POST', path: '/v1/events · order.created', status: '202', latency: '2 ms', tone: 'text-emerald-400' },
  { id: '2', method: 'POST', path: '/r/demo-orders', status: '200', latency: '18 ms', tone: 'text-emerald-400' },
  { id: '3', method: 'POST', path: '/r/demo-legacy', status: '503', latency: '42 ms', tone: 'text-rose-400' },
];

const ENDPOINT_ROWS = [
  {
    name: 'demo-orders',
    url: 'http://receiver:9000/r/demo-orders',
    role: 'ACTIVE',
    roleTone: 'border-emerald-500/40 text-emerald-300 bg-emerald-500/10',
    urls: '200 OK',
    metric: '1.4K',
    spark: 'M2 14 L12 11 L22 13 L32 7 L42 9 L52 4',
    lastActive: 'Now',
    orb: 'from-emerald-400 to-teal-600',
    detail: 'Circuit closed · 0 consecutive failures · Standard Webhooks v1 verified.',
  },
  {
    name: 'demo-fulfillment',
    url: 'http://receiver:9000/r/demo-fulfillment',
    role: 'RETRYING',
    roleTone: 'border-amber-500/40 text-amber-300 bg-amber-500/10',
    urls: '503 -> 200',
    metric: '412',
    spark: 'M2 12 L12 14 L22 6 L32 10 L42 7 L52 5',
    lastActive: '14s ago',
    orb: 'from-amber-400 to-orange-600',
    detail: 'Recovered on attempt #2 using full jitter backoff after initial 503.',
  },
  {
    name: 'demo-analytics',
    url: 'http://receiver:9000/r/demo-analytics',
    role: 'OPEN',
    roleTone: 'border-orange-500/40 text-orange-300 bg-orange-500/10',
    urls: 'HELD (5x)',
    metric: '89',
    spark: 'M2 6 L12 8 L22 12 L32 14 L42 14 L52 14',
    lastActive: '1m ago',
    orb: 'from-orange-400 to-rose-600',
    detail: 'Circuit tripped after 5 failures · Deliveries held without burning attempt_count.',
  },
  {
    name: 'demo-legacy',
    url: 'http://receiver:9000/r/demo-legacy',
    role: 'DEAD',
    roleTone: 'border-rose-500/40 text-rose-300 bg-rose-500/10',
    urls: '8/8 DLQ',
    metric: '24',
    spark: 'M2 8 L12 11 L22 13 L32 14 L42 13 L52 15',
    lastActive: '3m ago',
    orb: 'from-rose-400 to-pink-600',
    detail: 'Exhausted 8/8 attempts (error_class: http_5xx) · Ready for single or bulk DLQ replay.',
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
    <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-gradient-to-b from-[#ff9447] to-[#c45712] text-white shadow-sm ring-1 ring-inset ring-white/20">
      <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.5 16.5V11a6.5 6.5 0 0 1 13 0v5.5" />
        <path d="M9.5 16.5v-5a2.5 2.5 0 0 1 5 0v7" />
        <circle cx="14.5" cy="18.5" r="1.6" fill="#0A0D12" stroke="white" strokeWidth="1.4" />
      </svg>
    </span>
  );
}

export function LandingPage({ onOpenConsole, hasSession = false }: LandingPageProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  useRevealObserver(rootRef);

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [heroRows, setHeroRows] = useState(INITIAL_HERO_TRAFFIC);
  const [heroPulseCount, setHeroPulseCount] = useState(0);
  const [tickIdx, setTickIdx] = useState(0);

  const [selectedArchIdx, setSelectedArchIdx] = useState(0);
  const [activeTabId, setActiveTabId] = useState<PracticeTab['id']>('sse');
  const [selectedRowIdx, setSelectedRowIdx] = useState(0);
  const [copiedPayload, setCopiedPayload] = useState(false);

  const [selectedEndpointIdx, setSelectedEndpointIdx] = useState(0);
  const [benchMode, setBenchMode] = useState<'bench' | 'defaults'>('bench');
  const [copiedDemoCmd, setCopiedDemoCmd] = useState(false);
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [docsOpen, setDocsOpen] = useState(false);

  useEffect(() => {
    const id = window.setInterval(() => {
      setTickIdx((prev) => (prev + 1) % 3);
    }, 2400);
    return () => window.clearInterval(id);
  }, []);

  const activeTab = PRACTICE_TABS.find((t) => t.id === activeTabId) ?? PRACTICE_TABS[0];
  const activeRow = activeTab.rows[selectedRowIdx] ?? activeTab.rows[0];
  const activeArch = ARCH_ROUTES[selectedArchIdx] ?? ARCH_ROUTES[0];
  const activeEndpoint = ENDPOINT_ROWS[selectedEndpointIdx] ?? ENDPOINT_ROWS[0];

  const handleSelectTab = (tabId: PracticeTab['id']) => {
    setActiveTabId(tabId);
    setSelectedRowIdx(0);
    setCopiedPayload(false);
  };

  const handleJumpToPractice = (tabId: PracticeTab['id']) => {
    handleSelectTab(tabId);
    const el = document.getElementById('in-practice');
    el?.scrollIntoView({ behavior: 'smooth' });
  };

  const handleSimulateHeroEvent = () => {
    const next = heroPulseCount + 1;
    setHeroPulseCount(next);
    setHeroRows((prev) => [
      {
        id: `sim-${next}`,
        method: 'POST',
        path: `/v1/events · sim.event.${next}`,
        status: '202',
        latency: '2 ms',
        tone: 'text-emerald-400',
      },
      {
        id: `del-${next}`,
        method: 'POST',
        path: `/r/demo-orders · sig v1`,
        status: '200',
        latency: `${14 + (next % 9)} ms`,
        tone: 'text-emerald-400',
      },
      ...prev.slice(0, 1),
    ]);
    setTickIdx(0);
  };

  const handleCopyPayload = async () => {
    try {
      await navigator.clipboard.writeText(activeRow.payload);
      setCopiedPayload(true);
      window.setTimeout(() => setCopiedPayload(false), 1600);
    } catch {
      setCopiedPayload(true);
      window.setTimeout(() => setCopiedPayload(false), 1600);
    }
  };

  const handleCopyDemoCmd = async () => {
    try {
      await navigator.clipboard.writeText('make demo');
      setCopiedDemoCmd(true);
      window.setTimeout(() => setCopiedDemoCmd(false), 1600);
    } catch {
      setCopiedDemoCmd(true);
      window.setTimeout(() => setCopiedDemoCmd(false), 1600);
    }
  };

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
            <button
              type="button"
              onClick={() => setDocsOpen(true)}
              className="hidden sm:inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-white/10 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-white/25 hover:text-white"
            >
              <BookOpen className="h-3.5 w-3.5 text-[#e66f1e]" />
              <span>Docs</span>
            </button>
            <button
              type="button"
              onClick={onOpenConsole}
              className="hr-btn-amber inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-semibold"
            >
              <span>{hasSession ? 'Resume Console' : 'Open Console'}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen((v) => !v)}
              className="inline-flex cursor-pointer items-center justify-center rounded-md border border-white/10 p-1.5 text-slate-300 hover:text-white md:hidden"
            >
              {mobileMenuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {/* Mobile Nav Drawer */}
        {mobileMenuOpen && (
          <nav aria-label="Mobile" className="border-t border-white/[0.08] bg-[#0a0d12] px-4 py-3 md:hidden">
            <div className="flex flex-col gap-2 text-xs font-medium text-slate-300">
              {[
                { href: '#how-it-works', label: 'How it works' },
                { href: '#in-practice', label: 'In practice' },
                { href: '#security', label: 'Security' },
                { href: '#benchmarks', label: 'Benchmarks' },
                { href: '#faqs', label: 'FAQs' },
              ].map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className="rounded px-2 py-1.5 hover:bg-white/[0.05] hover:text-white"
                >
                  {link.label}
                </a>
              ))}
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setDocsOpen(true);
                }}
                className="cursor-pointer rounded px-2 py-1.5 text-left text-[#e66f1e] hover:bg-white/[0.05]"
              >
                Docs
              </button>
            </div>
          </nav>
        )}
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
              <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-2.5">
                <div className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                  <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                  <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                </div>
                <span className="font-mono text-[11px] text-slate-400">hookrelay.gateway</span>
                <button
                  type="button"
                  onClick={handleSimulateHeroEvent}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300 transition-colors hover:border-emerald-400/60 hover:bg-emerald-500/20"
                >
                  <Play className="h-2.5 w-2.5 fill-current" />
                  <span>Simulate event</span>
                </button>
              </div>

              <div className="p-4 sm:p-5">
                <div className="flex items-center justify-between font-mono text-[11px] tracking-wider uppercase">
                  <span className="text-slate-400">INGEST</span>
                  <span className="text-[#e66f1e]">POST /v1/events · 202</span>
                </div>

                {/* Concentric Amber Radar */}
                <button
                  type="button"
                  onClick={handleSimulateHeroEvent}
                  aria-label="Simulate webhook event pulse"
                  className="relative my-3 flex h-28 w-full cursor-pointer items-center justify-center overflow-hidden rounded-lg border border-white/[0.06] bg-[#0a0d12] transition-colors hover:border-[#e66f1e]/30"
                >
                  <span key={`r1-${heroPulseCount}`} className="hr-radar-ring absolute h-44 w-44 rounded-full border border-[#e66f1e]/15" />
                  <span
                    key={`r2-${heroPulseCount}`}
                    className="hr-radar-ring absolute h-32 w-32 rounded-full border border-[#e66f1e]/25"
                    style={{ animationDelay: '0.7s' }}
                  />
                  <span
                    key={`r3-${heroPulseCount}`}
                    className="hr-radar-ring absolute h-20 w-20 rounded-full border border-[#e66f1e]/40 bg-[#e66f1e]/10"
                    style={{ animationDelay: '1.4s' }}
                  />
                  <span className="relative h-5 w-5 rounded-full bg-gradient-to-b from-[#ff9f5a] to-[#d95f14] shadow-[0_0_24px_rgba(230,111,30,0.9)]" />
                </button>

                <div className="mt-4 flex items-center justify-between font-mono text-[11px] tracking-wider uppercase">
                  <span className="text-slate-400">DELIVERIES</span>
                  <span className="text-[#e66f1e]">SSE · /v1/stream</span>
                </div>

                <div className="mt-2.5 space-y-1.5">
                  {heroRows.map((item, idx) => {
                    const active = idx === tickIdx % heroRows.length;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => handleJumpToPractice('sse')}
                        className={`flex w-full cursor-pointer items-center justify-between rounded-md border px-3 py-2 text-left font-mono text-xs transition-all duration-200 ${
                          active
                            ? 'border-[#e66f1e]/40 bg-[#e66f1e]/[0.08]'
                            : 'border-white/[0.06] bg-white/[0.02] hover:border-white/20'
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
                      </button>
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
                <a href="#how-it-works" className="text-slate-200 transition-colors hover:text-[#e66f1e]">Rust · Axum</a>
                <a href="#how-it-works" className="transition-colors hover:text-white">PostgreSQL 16</a>
                <a href="#faqs" className="transition-colors hover:text-white">Redis 7</a>
                <button type="button" onClick={onOpenConsole} className="cursor-pointer transition-colors hover:text-white">React 19</button>
                <button type="button" onClick={() => handleJumpToPractice('signing')} className="cursor-pointer transition-colors hover:text-white">Standard Webhooks</button>
                <a href="#security" className="transition-colors hover:text-white">Prometheus</a>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* [ 01 ] THE PROBLEM */}
      <section className="relative border-t border-white/[0.06] bg-[#0a0d12] py-24 sm:py-32">
        <div className="mx-auto max-w-5xl px-4 sm:px-6">
          <div className="hr-reveal relative mx-auto max-w-3xl border border-white/[0.08] px-6 py-16 sm:px-14 sm:py-20">
            <span aria-hidden="true" className="absolute -top-1 -left-1 h-2 w-2 bg-white/70" />
            <span aria-hidden="true" className="absolute -top-1 -right-1 h-2 w-2 bg-white/70" />
            <span aria-hidden="true" className="absolute -bottom-1 -left-1 h-2 w-2 bg-white/70" />
            <span aria-hidden="true" className="absolute -bottom-1 -right-1 h-2 w-2 bg-white/70" />

            <div className="text-center font-mono text-xs tracking-[0.2em] uppercase">
              <span className="text-[#e66f1e]">[ 01 ]</span>{' '}
              <span className="text-slate-300">The Problem</span>
            </div>

            <button
              type="button"
              onClick={() => handleJumpToPractice('circuit')}
              className="mx-auto mt-10 block w-full max-w-sm cursor-pointer rounded-lg border border-white/10 bg-[#131823] px-4 py-3 text-left shadow-lg transition-all hover:-translate-y-0.5 hover:border-[#e66f1e]/40"
            >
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
            </button>

            <div className="my-12 text-center">
              <h2 className="text-2xl font-semibold tracking-tight text-white sm:text-4xl">
                Every team rebuilds the same retry loop.
              </h2>
              <p className="mx-auto mt-4 max-w-md text-base leading-relaxed text-slate-400 sm:text-lg">
                Background jobs that drop events on restart, hammer dead receivers without backoff, or blindly fetch
                internal metadata URLs.
              </p>
            </div>

            <button
              type="button"
              onClick={() => handleJumpToPractice('ssrf')}
              className="mx-auto block w-full max-w-sm cursor-pointer rounded-lg border border-white/10 bg-[#131823] px-4 py-3 text-left shadow-lg transition-all hover:-translate-y-0.5 hover:border-rose-500/40"
            >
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
            </button>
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
              <code className="rounded bg-black/[0.06] px-1.5 py-0.5 font-mono text-xs">202 Accepted</code>. Click any
              route below to trace it through the gateway.
            </p>
          </div>

          {/* Interactive Architecture Flow Card */}
          <div className="hr-reveal relative mt-12 border border-black/10 bg-[#ebe4dc]/70 p-5 sm:p-8">
            <CornerBrackets />
            <div className="grid items-center gap-6 lg:grid-cols-[1fr_auto_1.1fr_auto_1fr]">
              {/* Left: Producers */}
              <div className="space-y-3">
                <div className="font-mono text-[11px] tracking-[0.16em] text-[#5e5a55] uppercase">Producers</div>
                {ARCH_ROUTES.map((route, idx) => {
                  const selected = idx === selectedArchIdx;
                  return (
                    <button
                      key={route.id}
                      type="button"
                      onClick={() => setSelectedArchIdx(idx)}
                      className={`flex w-full cursor-pointer items-center justify-between rounded border px-3.5 py-2.5 text-left text-xs transition-all ${
                        selected
                          ? 'border-[#d95f14] bg-[#faf7f4] shadow-sm'
                          : 'border-black/10 bg-[#faf7f4]/75 hover:border-black/25'
                      }`}
                    >
                      <span className="font-medium text-[#161514]">{route.producer}</span>
                      <span className={`font-mono text-[11px] ${selected ? 'text-[#d95f14]' : 'text-[#5e5a55]'}`}>
                        {route.producerMeta}
                      </span>
                    </button>
                  );
                })}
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
                  {ARCH_ROUTES.map((route, idx) => {
                    const selected = idx === selectedArchIdx;
                    return (
                      <button
                        key={route.id}
                        type="button"
                        onClick={() => setSelectedArchIdx(idx)}
                        className={`block w-full cursor-pointer rounded px-3 py-1.5 text-left transition-colors ${
                          selected
                            ? 'bg-[#161514] text-white'
                            : 'bg-[#161514]/10 text-[#161514] hover:bg-[#161514]/20'
                        }`}
                      >
                        {route.coreStep}
                      </button>
                    );
                  })}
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
                {ARCH_ROUTES.map((route, idx) => {
                  const selected = idx === selectedArchIdx;
                  return (
                    <button
                      key={route.id}
                      type="button"
                      onClick={() => setSelectedArchIdx(idx)}
                      className={`block w-full cursor-pointer rounded border px-3.5 py-2.5 text-left text-xs transition-all ${
                        selected
                          ? 'border-[#d95f14] bg-[#faf7f4] shadow-sm'
                          : 'border-black/10 bg-[#faf7f4]/75 hover:border-black/25'
                      }`}
                    >
                      <div className="font-medium text-[#161514]">{route.receiver}</div>
                      <div className={`mt-0.5 font-mono text-[11px] ${selected ? 'text-[#d95f14]' : 'text-[#5e5a55]'}`}>
                        {route.receiverMeta}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Live Route Trace Readout */}
            <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded border border-black/10 bg-[#161514] px-4 py-3 font-mono text-xs text-slate-200">
              <span>
                <span className="text-[#e66f1e]">TRACE:</span> {activeArch.trace}
              </span>
              <button
                type="button"
                onClick={onOpenConsole}
                className="shrink-0 cursor-pointer text-[#e66f1e] underline-offset-4 hover:underline"
              >
                Try in Console →
              </button>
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
                      onClick={() => handleSelectTab(tab.id)}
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
                  {/* Clickable Sidebar */}
                  <div className="border-b border-white/[0.08] p-4 md:border-r md:border-b-0">
                    <div className="font-mono text-[10px] tracking-[0.18em] text-slate-500 uppercase">
                      {activeTab.sidebarTitle}
                    </div>
                    <div className="mt-3 space-y-1 font-mono text-xs">
                      {activeTab.sidebarItems.map((item, idx) => {
                        const selected = idx === selectedRowIdx;
                        return (
                          <button
                            key={item.name}
                            type="button"
                            onClick={() => setSelectedRowIdx(idx)}
                            className={`flex w-full cursor-pointer items-center justify-between rounded px-2.5 py-1.5 text-left transition-colors ${
                              selected ? 'bg-white/12 text-white' : 'text-slate-400 hover:bg-white/[0.05] hover:text-slate-200'
                            }`}
                          >
                            <span className="truncate">{item.name}</span>
                            <span className="text-slate-400">{item.port}</span>
                          </button>
                        );
                      })}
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

                  {/* Clickable Traffic Rows & JSON */}
                  <div className="p-4 sm:p-6">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
                      <span className="tracking-[0.16em] text-slate-400 uppercase">Inspect Traffic</span>
                      <span className="text-[#e66f1e]">{activeTab.endpointHost}</span>
                    </div>

                    <div className="mt-4 space-y-2">
                      {activeTab.rows.map((row, idx) => {
                        const selected = idx === selectedRowIdx;
                        return (
                          <button
                            key={row.path}
                            type="button"
                            onClick={() => setSelectedRowIdx(idx)}
                            className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded border px-3 py-2 text-left font-mono text-xs transition-colors ${
                              selected
                                ? 'border-[#e66f1e]/50 bg-[#e66f1e]/10'
                                : 'border-white/[0.07] bg-white/[0.03] hover:border-white/20'
                            }`}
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
                          </button>
                        );
                      })}
                    </div>

                    <div className="relative mt-4">
                      <button
                        type="button"
                        onClick={handleCopyPayload}
                        aria-label="Copy JSON payload"
                        className="absolute top-2.5 right-2.5 inline-flex cursor-pointer items-center gap-1 rounded border border-white/12 bg-white/[0.05] px-2 py-1 font-mono text-[10px] text-slate-300 transition-colors hover:border-white/25 hover:text-white"
                      >
                        {copiedPayload ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedPayload ? 'Copied' : 'Copy'}</span>
                      </button>
                      <pre className="overflow-x-auto rounded border border-white/[0.07] bg-[#080b10] p-4 font-mono text-xs leading-relaxed text-emerald-300">
                        <code>{activeRow.payload}</code>
                      </pre>
                    </div>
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

          {/* 6 Clickable Security Cards */}
          <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[
              { icon: ShieldAlert, title: 'SSRF DNS Pinning', desc: 'Blocks metadata, private, CGNAT & rebinding at send-time', tab: 'ssrf' as const },
              { icon: Zap, title: 'Circuit Breakers', desc: 'Atomic half_open probes stored in Postgres FOR UPDATE', tab: 'circuit' as const },
              { icon: FileCheck2, title: 'HMAC-SHA256', desc: 'Standard Webhooks signing with overlap secret rotation', tab: 'signing' as const },
              { icon: KeyRound, title: 'hrk_ API Keys', desc: 'SHA-256 hashed keys with subtle::ConstantTimeEq', tab: null },
              { icon: Lock, title: '404 Isolation', desc: 'Cross-tenant lookups always return 404, never 403', tab: null },
              { icon: Activity, title: 'Observability', desc: 'Prometheus /metrics + pre-provisioned Grafana dashboard', tab: 'sse' as const },
            ].map((card) => {
              const Icon = card.icon;
              return (
                <button
                  key={card.title}
                  type="button"
                  onClick={() => (card.tab ? handleJumpToPractice(card.tab) : onOpenConsole())}
                  className="group relative cursor-pointer border border-black/10 bg-[#faf7f4]/70 p-6 text-left transition-all hover:border-[#d95f14]/50 hover:bg-[#faf7f4]"
                >
                  <CornerBrackets />
                  <div className="flex items-center justify-between">
                    <Icon className="h-5 w-5 text-[#e66f1e]" />
                    <ArrowRight className="h-3.5 w-3.5 text-[#5e5a55] opacity-0 transition-opacity group-hover:opacity-100" />
                  </div>
                  <h3 className="mt-6 font-mono text-base font-medium text-[#161514]">{card.title}</h3>
                  <p className="mt-1 text-xs leading-relaxed text-[#5e5a55]">{card.desc}</p>
                </button>
              );
            })}
          </div>

          {/* Embedded Interactive Dark Endpoints Table */}
          <div className="hr-reveal mt-10 overflow-hidden rounded-lg border border-black/15 bg-[#0e1218] text-slate-200 shadow-xl">
            <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-3.5 font-mono text-xs">
              <span>
                ENDPOINTS · <strong className="text-white">4</strong>
                <span className="text-slate-500">/4</span>
              </span>
              <span className="text-[#e66f1e]">tenant: demo (click row to inspect)</span>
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
                  {ENDPOINT_ROWS.map((row, idx) => {
                    const selected = idx === selectedEndpointIdx;
                    return (
                      <tr
                        key={row.name}
                        onClick={() => setSelectedEndpointIdx(idx)}
                        className={`cursor-pointer transition-colors ${
                          selected ? 'bg-[#e66f1e]/[0.09]' : 'hover:bg-white/[0.03]'
                        }`}
                      >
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
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Endpoint Inspector Footer */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.08] bg-[#0a0d12] px-5 py-3 font-mono text-xs">
              <div className="min-w-0">
                <span className="text-[#e66f1e]">{activeEndpoint.url}</span>
                <span className="mx-2 text-slate-600">·</span>
                <span className="text-slate-300">{activeEndpoint.detail}</span>
              </div>
              <button
                type="button"
                onClick={onOpenConsole}
                className="shrink-0 cursor-pointer text-white underline-offset-4 hover:text-[#e66f1e] hover:underline"
              >
                Open in Console →
              </button>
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

          <div className="mt-10 grid gap-5 lg:grid-cols-3">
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

          {/* Bottom One-Command Bar with Copy */}
          <div className="relative mt-5 flex flex-wrap items-center justify-between gap-4 border border-black/10 bg-[#faf7f4]/80 px-6 py-4">
            <CornerBrackets />
            <div>
              <div className="font-mono text-xs tracking-[0.16em] text-[#d95f14] uppercase">One-Command Demo</div>
              <p className="mt-0.5 text-xs text-[#5e5a55]">
                Run <code className="font-mono text-[#161514]">make demo</code> to seed endpoints, retries, dead letters & open circuits.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopyDemoCmd}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-black/15 bg-white px-3.5 py-2 font-mono text-xs font-medium text-[#161514] transition-colors hover:bg-black/[0.04]"
              >
                {copiedDemoCmd ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedDemoCmd ? 'Copied make demo' : 'Copy make demo'}</span>
              </button>
              <button
                type="button"
                onClick={onOpenConsole}
                className="hr-btn-amber cursor-pointer rounded px-4 py-2 text-xs font-semibold"
              >
                Open Console
              </button>
            </div>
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
                href: 'https://github.com/saswatdutta1310/HookRelay/blob/main/backend/src/services/events.rs',
                orb: 'from-rose-400 to-orange-500',
              },
              {
                quote: 'Resolves DNS once, checks 15 IP classification ranges, and pins the validated SocketAddr directly in reqwest.',
                name: 'SsrfDnsResolver',
                tag: 'services/ssrf.rs',
                href: 'https://github.com/saswatdutta1310/HookRelay/blob/main/backend/src/services/ssrf.rs',
                orb: 'from-violet-400 to-indigo-600',
              },
              {
                quote: 'Tracks consecutive failures in Postgres FOR UPDATE and claims exactly one atomic half_open probe across workers.',
                name: 'Circuit Breaker',
                tag: 'services/circuit.rs',
                href: 'https://github.com/saswatdutta1310/HookRelay/blob/main/backend/src/services/circuit.rs',
                orb: 'from-cyan-400 to-teal-600',
              },
              {
                quote: 'Signs exact payload bytes with whsec_ HMAC-SHA256 and supports overlap windows for zero-downtime secret rotation.',
                name: 'Standard Webhooks',
                tag: 'services/signing.rs',
                href: 'https://github.com/saswatdutta1310/HookRelay/blob/main/backend/src/services/signing.rs',
                orb: 'from-emerald-400 to-green-600',
              },
              {
                quote: 'Streams live delivery transitions via fetch() SSE with Authorization: Bearer and bounded resync recovery.',
                name: 'SseHub + Console',
                tag: 'services/sse.rs',
                href: 'https://github.com/saswatdutta1310/HookRelay/blob/main/backend/src/services/sse.rs',
                orb: 'from-amber-400 to-yellow-600',
              },
              {
                quote: 'Exposes low-cardinality Prometheus metrics and OpenAPI 3.1 Swagger UI at /docs/ with zero external SaaS.',
                name: 'Metrics & OpenAPI',
                tag: 'services/metrics.rs',
                href: 'https://github.com/saswatdutta1310/HookRelay/blob/main/backend/src/services/metrics.rs',
                orb: 'from-sky-400 to-blue-600',
              },
            ].map((item) => (
              <a
                key={item.name}
                href={item.href}
                target="_blank"
                rel="noreferrer"
                className="group relative block border border-white/10 bg-[#0d1119] p-6 transition-colors hover:border-[#e66f1e]/40"
              >
                <CornerBrackets dark />
                <p className="text-xs leading-relaxed text-slate-300 sm:text-sm">&ldquo;{item.quote}&rdquo;</p>
                <div className="mt-6 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <span className={`h-7 w-7 rounded-full bg-gradient-to-br ${item.orb}`} />
                    <div>
                      <div className="font-mono text-xs font-semibold text-white">{item.name}</div>
                      <div className="font-mono text-[11px] text-slate-500">{item.tag}</div>
                    </div>
                  </div>
                  <ExternalLink className="h-3.5 w-3.5 text-slate-500 transition-colors group-hover:text-[#e66f1e]" />
                </div>
              </a>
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
                  <button
                    type="button"
                    onClick={() => setDocsOpen(true)}
                    className="inline-flex cursor-pointer items-center rounded border border-white/20 bg-white/[0.06] px-5 py-2.5 text-xs font-medium text-white transition-colors hover:bg-white/[0.12]"
                  >
                    Read Docs
                  </button>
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

      <DocsDrawer
        open={docsOpen}
        onClose={() => setDocsOpen(false)}
        onOpenConsole={onOpenConsole}
      />
    </div>
  );
}
