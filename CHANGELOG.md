# Changelog

All notable changes to HookRelay are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - YYYY-MM-DD

Initial Milestone 1–4 release of HookRelay, a self-hosted webhook delivery gateway and observability console.

### Added

- **Milestone 1 — Core Ingest & Delivery Gateway**
  - Axum 0.8 REST API (`/healthz`, `/v1/endpoints`, `/v1/events`, `/v1/deliveries`, `/v1/deliveries/{id}/attempts`) backed by PostgreSQL 16 migrations.
  - Atomic event creation + fan-out delivery persistence in a single PostgreSQL transaction.
  - React + TypeScript + Vite + Tailwind CSS v4 observability console with endpoint registration, event sender, delivery table, and attempt waterfall.
- **Milestone 2 — Durable Async Worker, Retries & Dead-Letter Replay**
  - Bounded concurrent async worker pool (`WORKER_CONCURRENCY=16`) claiming deliveries via `FOR UPDATE SKIP LOCKED` with lease recovery (`LEASE_SECS=60`).
  - Redis 7 (`hookrelay:wake`) best-effort wake-up pub/sub accelerator with automatic polling fallback (`WORKER_POLL_MS=1000`) and proven zero-loss when Redis is down or flushed.
  - Exponential backoff with full jitter (`RETRY_SCHEDULE_SECS`), `Retry-After` handling on `429`/`503` (`RETRY_AFTER_CAP_SECS`), dead-letter (`dead`) state, and single/bulk replay (`POST /v1/deliveries/{id}/replay`, `POST /v1/deliveries/replay`).
  - `Idempotency-Key` deduplication on `POST /v1/events` (`200` with `Idempotent-Replayed: true`, `409 idempotency_conflict` on payload mismatch).
  - Chaos test receiver (`tools/receiver`) supporting configurable failure rates, status codes, delays, and signature verification.
- **Milestone 3 — Signing, SSRF Guard, Circuit Breakers & Live SSE**
  - Standard Webhooks HMAC-SHA256 signing (`whsec_...`, `webhook-id`, `webhook-timestamp`, `webhook-signature`) with zero-downtime overlap secret rotation (`POST /v1/endpoints/{id}/rotate-secret`).
  - Shared SSRF egress guard at registration, dry-run (`POST /v1/ssrf/check`), and send-time with single-resolve DNS pinning, blocking loopback, private RFC1918/ULA, CGNAT, link-local, cloud metadata (`169.254.0.0/16`, `fe80::/10`), embedded-IPv4 IPv6, alternate IPv4 encodings, and disallowed ports; blocked deliveries terminate as non-replayable `blocked`.
  - Durable PostgreSQL per-endpoint circuit breakers (`closed`, `open`, `half_open`) with exponential open backoff (`CB_OPEN_SECS`..`CB_MAX_OPEN_SECS`), single atomic probe claiming, and manual reset (`POST /v1/endpoints/{id}/circuit/reset`).
  - Live Server-Sent Events stream (`GET /v1/stream`) with `SSE_MAX_CLIENTS` limit, 15s keepalives, and `resync` events on lag, plus console Attack Lab and client-side Web Crypto Verify Playground.
- **Milestone 4 — Multi-Tenancy, Observability, Benchmarks & Full Compose Stack**
  - Multi-tenant isolation (`tenants`, `api_keys` with `hrk_<prefix>_<secret>` SHA-256 hashing and `subtle::ConstantTimeEq`, `404 not_found` on cross-tenant lookups) and `hookrelay admin` CLI (`create-tenant`, `create-key`, `revoke-key`).
  - Per-API-key Redis fixed-window rate limiting (`RATE_LIMIT_PER_SEC`, `RateLimit-*` headers, `429` + `Retry-After`, fail-open on Redis outage).
  - OpenAPI 3.1 specification (`/openapi.json`) and Swagger UI (`/docs/`), Prometheus `/metrics` (with optional `METRICS_TOKEN`), Grafana **HookRelay Operations** dashboard, and Docker Compose profiles (`--profile app`, `--profile observability`).
  - Multi-phase benchmark harness (`tools/bench`) and end-to-end smoke suite (`scripts/smoke*.sh`).
