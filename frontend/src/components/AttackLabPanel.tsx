import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Shield,
  ShieldBan,
  ShieldCheck,
} from 'lucide-react';
import { apiClient } from '../api/client';
import {
  ApiHttpError,
  type CreateEndpointResponse,
  type SsrfCategory,
  type SsrfCheckResponse,
} from '../api/types';

const ATTACK_LAB_PRESETS: Array<{ label: string; url: string }> = [
  { label: 'localhost', url: 'http://localhost/hook' },
  { label: '127.0.0.1', url: 'http://127.0.0.1/hook' },
  { label: '169.254.169.254', url: 'http://169.254.169.254/latest/meta-data' },
  { label: 'http://2130706433', url: 'http://2130706433/hook' },
  { label: '[::1]', url: 'http://[::1]/hook' },
  { label: '[::ffff:127.0.0.1]', url: 'http://[::ffff:127.0.0.1]/hook' },
  { label: '10.0.0.1', url: 'http://10.0.0.1/hook' },
  { label: '100.64.0.1', url: 'http://100.64.0.1/hook' },
  { label: 'user:pass@host', url: 'http://user:pass@example.com/hook' },
  { label: 'port 22', url: 'http://example.com:22/hook' },
];

const SSRF_CATEGORY_EXPLANATIONS: Record<SsrfCategory, string> = {
  public: 'Publicly routable IP address permitted by egress policy.',
  loopback: 'Loopback interface (127.0.0.0/8 or ::1) — reaches the HookRelay host itself.',
  private: 'RFC1918 private network (10/8, 172.16/12, 192.168/16) — internal LAN access.',
  link_local: 'Link-local address (169.254.0.0/16 or fe80::/10) — always forbidden.',
  cloud_metadata: 'Cloud instance metadata service (169.254.169.254 / fd00:ec2::254) — exposes IAM credentials.',
  cgnat: 'Carrier-Grade NAT (100.64.0.0/10) — internal provider/container mesh range.',
  unspecified: 'Unspecified address (0.0.0.0/8 or ::) — binds/targets local interfaces.',
  multicast: 'Multicast range (224.0.0.0/4 or ff00::/8) — non-unicast destination.',
  reserved: 'Reserved/special-use range (192.0.0.0/24, 198.18.0.0/15, 240.0.0.0/4, 255.255.255.255).',
  ipv6_ula: 'IPv6 Unique Local Address (fc00::/7) — private IPv6 network.',
  ipv6_embedded_v4: 'IPv6 address embedding IPv4 (::ffff:0:0/96, NAT64, 6to4, or Teredo) — common SSRF bypass.',
  bad_scheme: 'Disallowed URL scheme (only http/https permitted, or https-only when enforced).',
  bad_port: 'Port is outside SSRF_ALLOWED_PORTS (default 80, 443).',
  credentials: 'Embedded user:pass@ credentials in URL authority.',
  unresolvable: 'Hostname did not resolve to any DNS A/AAAA record.',
};

interface AttackLabPanelProps {
  onEndpointCreated: (created: CreateEndpointResponse) => void;
}

export function AttackLabPanel({ onEndpointCreated }: AttackLabPanelProps) {
  const [urlInput, setUrlInput] = useState<string>('http://169.254.169.254/latest/meta-data');
  const [checking, setChecking] = useState<boolean>(false);
  const [checkResult, setCheckResult] = useState<SsrfCheckResponse | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  const [registering, setRegistering] = useState<boolean>(false);
  const [registerOutcome, setRegisterOutcome] = useState<{
    status: number;
    code?: string;
    message: string;
    details?: Array<{ field: string; message: string }>;
  } | null>(null);

  const runCheck = async (targetUrl: string) => {
    if (checking) return;
    setChecking(true);
    setCheckError(null);
    setRegisterOutcome(null);
    try {
      const res = await apiClient.checkSsrf(targetUrl);
      setCheckResult(res);
    } catch (err: unknown) {
      setCheckError(err instanceof Error ? err.message : 'SSRF dry-run failed.');
    } finally {
      setChecking(false);
    }
  };

  const handleTryRegister = async () => {
    if (registering) return;
    setRegistering(true);
    setRegisterOutcome(null);
    try {
      const created = await apiClient.createEndpoint({ url: urlInput.trim() });
      onEndpointCreated(created);
      setRegisterOutcome({
        status: 201,
        message: `Registered endpoint ${created.id} (permitted by current policy).`,
      });
    } catch (err: unknown) {
      if (err instanceof ApiHttpError) {
        setRegisterOutcome({
          status: err.status,
          code: err.code,
          message: err.message,
          details: err.details,
        });
      } else {
        setRegisterOutcome({
          status: 500,
          message: err instanceof Error ? err.message : 'Registration failed.',
        });
      }
    } finally {
      setRegistering(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-5 p-5">
      <div className="rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--hr-text)]">
              <Shield className="h-4 w-4 text-[var(--hr-accent-text)]" aria-hidden="true" />
              SSRF Attack Lab (Dry-Run & Registration Policy)
            </h2>
            <p className="mt-0.5 text-xs text-[var(--hr-text-subtle)]">
              Tests <code className="font-mono">POST /v1/ssrf/check</code> (DNS lookup only, never connects)
              and lets you verify <code className="font-mono">POST /v1/endpoints</code> rejects blocked targets with HTTP 422.
            </p>
          </div>
          {checkResult && (
            <span
              className={
                checkResult.allow_private_targets
                  ? 'rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-700 dark:text-amber-300'
                  : 'rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300'
              }
            >
              ALLOW_PRIVATE_TARGETS={String(checkResult.allow_private_targets)}
            </span>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runCheck(urlInput);
          }}
          className="mt-4 flex flex-wrap gap-2"
        >
          <label htmlFor="attack-lab-url" className="sr-only">
            Target URL to test
          </label>
          <input
            id="attack-lab-url"
            type="text"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="http://169.254.169.254/latest/meta-data"
            className="min-w-64 flex-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-bg)] px-3 py-2 font-mono text-xs text-[var(--hr-text)]"
          />
          <button
            type="submit"
            disabled={checking}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 dark:text-slate-950"
          >
            {checking && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            Check URL
          </button>
          <button
            type="button"
            onClick={() => void handleTryRegister()}
            disabled={registering}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3.5 py-2 text-xs font-semibold text-[var(--hr-text)] hover:bg-[var(--hr-bg)] disabled:opacity-50"
          >
            {registering && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            Try to register anyway
          </button>
        </form>

        <div className="mt-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
            One-click attack presets
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {ATTACK_LAB_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  setUrlInput(preset.url);
                  void runCheck(preset.url);
                }}
                className="rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2.5 py-1 font-mono text-[11px] text-[var(--hr-text)] transition-colors hover:border-[var(--hr-accent)] hover:text-[var(--hr-accent-text)]"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {checkError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3.5 text-xs text-rose-800 dark:text-rose-200"
        >
          {checkError}
        </div>
      )}

      {checkResult && (
        <section
          aria-label="SSRF check verdict"
          className="space-y-4 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] p-4"
        >
          <div
            className={
              checkResult.allowed
                ? 'flex items-start gap-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3.5 text-emerald-900 dark:text-emerald-100'
                : 'flex items-start gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3.5 text-rose-900 dark:text-rose-100'
            }
          >
            {checkResult.allowed ? (
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            ) : (
              <ShieldBan className="mt-0.5 h-5 w-5 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">
                  {checkResult.allowed ? 'Allowed by SSRF policy' : 'Blocked by SSRF policy'}
                </span>
                {checkResult.host && (
                  <code className="rounded border border-current/20 px-1.5 py-0.5 font-mono text-[11px]">
                    host: {checkResult.host}
                  </code>
                )}
                {checkResult.category && (
                  <code className="rounded border border-current/20 px-1.5 py-0.5 font-mono text-[11px]">
                    {checkResult.category}
                  </code>
                )}
              </div>
              {checkResult.reason && (
                <p className="mt-1 text-xs">{checkResult.reason}</p>
              )}
              {checkResult.category && (
                <p className="mt-1 text-xs opacity-85">
                  {SSRF_CATEGORY_EXPLANATIONS[checkResult.category]}
                </p>
              )}
            </div>
          </div>

          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--hr-text-subtle)]">
              Per-IP Verdicts ({checkResult.resolved.length})
            </h3>
            {checkResult.resolved.length === 0 ? (
              <p className="mt-2 text-xs text-[var(--hr-text-subtle)]">
                No IP addresses resolved or pre-connect validation rejected the URL before DNS lookup.
              </p>
            ) : (
              <div className="mt-2 space-y-2">
                {checkResult.resolved.map((item) => (
                  <div
                    key={`${item.ip}-${item.category}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      {item.allowed ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-500" aria-hidden="true" />
                      ) : (
                        <AlertTriangle className="h-4 w-4 text-rose-500" aria-hidden="true" />
                      )}
                      <code className="font-mono font-semibold text-[var(--hr-text)]">
                        {item.ip}
                      </code>
                      <span className="rounded border border-[var(--hr-border)] bg-[var(--hr-panel)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--hr-text-muted)]">
                        {item.category}
                      </span>
                    </div>
                    <span className="text-xs text-[var(--hr-text-muted)]">
                      {SSRF_CATEGORY_EXPLANATIONS[item.category]}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {registerOutcome && (
        <div
          role="alert"
          className={
            registerOutcome.status === 201
              ? 'rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-900 dark:text-amber-100'
              : 'rounded-lg border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-900 dark:text-rose-100'
          }
        >
          <p className="font-mono font-semibold">
            POST /v1/endpoints → HTTP {registerOutcome.status}
            {registerOutcome.code ? ` (${registerOutcome.code})` : ''}
          </p>
          <p className="mt-1">{registerOutcome.message}</p>
          {registerOutcome.details && registerOutcome.details.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-4 font-mono text-[11px]">
              {registerOutcome.details.map((d, i) => (
                <li key={i}>
                  {d.field}: {d.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
