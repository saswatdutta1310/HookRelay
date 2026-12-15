import { useEffect, useState } from 'react';
import { BookOpen, Check, Copy, ExternalLink, X } from 'lucide-react';

export interface DocsDrawerProps {
  open: boolean;
  onClose: () => void;
  onOpenConsole: () => void;
}

type DocsTab = 'quickstart' | 'api' | 'config';

const QUICKSTART_SNIPPET = `# 1. Start stack + seed demo endpoints, retries, DLQ & open circuit
make demo

# 2. Or start clean production-like stack
make up
docker compose --profile app exec backend /app/hookrelay admin create-tenant --name demo`;

const API_SNIPPET = `export API_KEY="hrk_..."

# Register webhook endpoint (returns one-time whsec_ signing secret)
curl -sf -X POST http://localhost:8080/v1/endpoints \\
  -H "Authorization: Bearer \${API_KEY}" \\
  -H "Content-Type: application/json" \\
  -d '{"url":"http://receiver:9000/r/demo","event_types":["order.created"]}'

# Send event (1-tx Postgres durability + Idempotency-Key)
curl -sf -X POST http://localhost:8080/v1/events \\
  -H "Authorization: Bearer \${API_KEY}" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: order-101" \\
  -d '{"type":"order.created","data":{"order_id":"ord_101","amount":4900}}'

# Dry-run SSRF check
curl -sf -X POST http://localhost:8080/v1/ssrf/check \\
  -H "Authorization: Bearer \${API_KEY}" \\
  -H "Content-Type: application/json" \\
  -d '{"url":"http://169.254.169.254/latest/meta-data/"}'`;

const CONFIG_SNIPPET = `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay
REDIS_URL=redis://localhost:6379
WORKER_CONCURRENCY=16
RETRY_SCHEDULE_SECS=10,60,300,1800,7200,21600,43200
ALLOW_PRIVATE_TARGETS=false
SSRF_ALLOW_HOSTS=receiver
SSRF_ALLOWED_PORTS=80,443
CB_FAILURE_THRESHOLD=5
CB_OPEN_SECS=60
RATE_LIMIT_PER_SEC=100`;

export function DocsDrawer({ open, onClose, onOpenConsole }: DocsDrawerProps) {
  const [tab, setTab] = useState<DocsTab>('quickstart');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const snippet =
    tab === 'quickstart'
      ? QUICKSTART_SNIPPET
      : tab === 'api'
        ? API_SNIPPET
        : CONFIG_SNIPPET;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="hookrelay-docs-title"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-2xl flex-col border-l border-white/12 bg-[#0d1118] text-slate-200 shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/[0.08] px-6 py-4">
          <div className="flex items-center gap-2.5">
            <BookOpen className="h-4 w-4 text-[#e66f1e]" />
            <h2 id="hookrelay-docs-title" className="font-mono text-sm font-semibold text-white">
              HookRelay Documentation
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close documentation"
            onClick={onClose}
            className="cursor-pointer rounded border border-white/10 p-1.5 text-slate-400 transition-colors hover:border-white/25 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.08] px-6 py-3">
          {[
            { id: 'quickstart' as const, label: '60s Quickstart' },
            { id: 'api' as const, label: 'REST API (curl)' },
            { id: 'config' as const, label: 'Env & Security' },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setTab(item.id);
                setCopied(false);
              }}
              className={`cursor-pointer rounded border px-3 py-1.5 font-mono text-xs transition-colors ${
                tab === item.id
                  ? 'border-[#e66f1e] bg-[#e66f1e] text-white'
                  : 'border-white/10 bg-white/[0.03] text-slate-300 hover:border-white/25'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5 text-xs leading-relaxed">
          <div className="relative">
            <button
              type="button"
              onClick={handleCopy}
              className="absolute top-2.5 right-2.5 inline-flex cursor-pointer items-center gap-1 rounded border border-white/15 bg-white/[0.06] px-2.5 py-1 font-mono text-[11px] text-slate-200 hover:border-white/30"
            >
              {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <pre className="overflow-x-auto rounded-lg border border-white/10 bg-[#080b10] p-4 font-mono text-xs text-emerald-300">
              <code>{snippet}</code>
            </pre>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {[
              {
                title: 'Interactive Swagger UI',
                desc: 'Live OpenAPI 3.1 explorer when backend is running.',
                href: '/docs/',
                external: false,
              },
              {
                title: 'Architecture & Diagrams',
                desc: 'Ingest, delivery state machine, lease & SSE hub.',
                href: 'https://github.com/saswatdutta1310/HookRelay/blob/main/docs/ARCHITECTURE.md',
                external: true,
              },
              {
                title: 'Design Decisions',
                desc: 'Why Postgres queue, DNS pinning, and Standard Webhooks.',
                href: 'https://github.com/saswatdutta1310/HookRelay/blob/main/docs/DESIGN_DECISIONS.md',
                external: true,
              },
              {
                title: 'Benchmarks Report',
                desc: '8,281 req/s ingest · 834.8/s E2E · 0 lost under chaos.',
                href: 'https://github.com/saswatdutta1310/HookRelay/blob/main/docs/BENCHMARKS.md',
                external: true,
              },
            ].map((doc) => (
              <a
                key={doc.title}
                href={doc.href}
                target={doc.external ? '_blank' : undefined}
                rel={doc.external ? 'noreferrer' : undefined}
                className="group rounded-lg border border-white/10 bg-white/[0.02] p-3.5 transition-colors hover:border-[#e66f1e]/40"
              >
                <div className="flex items-center justify-between font-mono text-xs font-medium text-white">
                  <span>{doc.title}</span>
                  <ExternalLink className="h-3 w-3 text-slate-500 group-hover:text-[#e66f1e]" />
                </div>
                <p className="mt-1 text-[11px] text-slate-400">{doc.desc}</p>
              </a>
            ))}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-white/[0.08] px-6 py-3.5">
          <a
            href="/docs/"
            className="font-mono text-xs text-slate-300 underline-offset-4 hover:text-white hover:underline"
          >
            Open Swagger UI (/docs/)
          </a>
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenConsole();
            }}
            className="hr-btn-amber cursor-pointer rounded px-4 py-1.5 text-xs font-semibold"
          >
            Open Console →
          </button>
        </div>
      </div>
    </div>
  );
}
