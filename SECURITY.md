# Security Policy

> **Audit status:** HookRelay has **not** undergone a third-party security audit. Review the design, configuration defaults, and known limitations in [README.md](README.md) and [docs/DESIGN_DECISIONS.md](docs/DESIGN_DECISIONS.md) before deploying in sensitive environments.

## Supported Versions

| Version / Branch | Supported |
| --- | --- |
| `0.1.x` (`main`) | Yes |

## Reporting a Vulnerability

Please report security vulnerabilities **privately** through GitHub's private vulnerability reporting feature:

- Open the repository's **Security** tab on GitHub (`https://github.com/saswatdutta1310/HookRelay/security/advisories/new`) and submit a private advisory.
- **Do not** open a public GitHub issue, pull request, or discussion for suspected security vulnerabilities.

Please include:
- A description of the vulnerability and its potential impact.
- Steps to reproduce or a minimal proof-of-concept.
- Any relevant configuration (`ALLOW_PRIVATE_TARGETS`, `SSRF_ALLOW_HOSTS`, `METRICS_TOKEN`, etc.).

## Scope

In scope:
- Rust backend API, worker, SSRF guard, Standard Webhooks signing, and auth/tenancy (`backend/`)
- React console and nginx reverse proxy / CSP headers (`frontend/`)
- Container and deployment definitions (`docker-compose.yml`, `backend/Dockerfile`, `frontend/Dockerfile`)

Known operational tradeoffs (documented, not treated as hidden bugs):
- **Endpoint signing secrets at rest**: `endpoint_secrets.secret` (`whsec_...`) is stored in plaintext in PostgreSQL so workers can compute HMAC-SHA256 signatures. Operators are responsible for encrypting database volumes and backups. Tenant API keys (`api_keys.key_hash`) are stored as SHA-256 hashes only.
- **Browser credential storage**: The React console stores the tenant API key in `window.sessionStorage` (cleared on tab close) and relies on nginx `Content-Security-Policy` (`script-src 'self'`) and text-only rendering to mitigate XSS exposure.
- **`/metrics` exposure**: Prometheus metrics are served unauthenticated unless `METRICS_TOKEN` is set; restrict `/metrics` at the network layer or set `METRICS_TOKEN` in production.
- **SSRF dev overrides**: Setting `ALLOW_PRIVATE_TARGETS=true` permits loopback and RFC1918/ULA targets for local testing (link-local and cloud metadata `169.254.0.0/16`, `fe80::/10` remain blocked). Keep `ALLOW_PRIVATE_TARGETS=false` in production and use `SSRF_ALLOW_HOSTS` only for explicit trusted hostnames.
