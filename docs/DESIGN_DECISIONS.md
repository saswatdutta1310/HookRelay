# HookRelay Design Decisions

This document records the core architectural trade-offs made in HookRelay (Milestones 1–4) and the alternatives considered for each.

## 1. PostgreSQL as the Scheduler and Queue (`FOR UPDATE SKIP LOCKED`)

- **Decision**: Store `events`, `deliveries`, `delivery_attempts`, and `endpoints` (including circuit breaker state) in PostgreSQL 16, and claim due deliveries with `FOR UPDATE OF d SKIP LOCKED` and lease timestamps (`locked_until`).
- **Context**: HookRelay promises **no silent loss** and **explainable failures**. Every event must be persisted atomically with its fan-out deliveries, and every attempt must be queryable by delivery, endpoint, and state.
- **Alternatives Considered**:
  - **Redis-only queue (Lists/Streams)**: Fast, but requires dual-write or outbox synchronization between Redis and PostgreSQL. If Redis loses memory or flushes, queued jobs vanish or drift from attempt history.
  - **External broker (Kafka / RabbitMQ / NATS)**: Adds operational weight, violates the one-command minimal footprint (`Postgres + Redis`), and still requires a database for arbitrary filtering, cursor pagination, and attempt timelines.
- **Consequences**:
  - **Positive**: Event creation + delivery fan-out is one ACID transaction (`202 Accepted` means it is on disk). Crash recovery is handled by `locked_until < now()` without external reconcilers.
  - **Negative**: Single-primary PostgreSQL write throughput bounds peak delivery-state update rate (`~834.8 deliveries/s` E2E in local Compose benchmarks; see [docs/BENCHMARKS.md](BENCHMARKS.md)).

## 2. Redis as an Accelerator (Not Source of Truth)

- **Decision**: Use Redis 7 strictly as a best-effort wake-up pub/sub bus (`hookrelay:wake`) and per-key fixed-window rate limiter (`hr:rl:{api_key_id}:{sec}`), with automatic fallback to `WORKER_POLL_MS` (`1000ms`) polling and fail-open rate limiting when Redis is unavailable.
- **Context**: Polling PostgreSQL every 10ms wastes CPU when idle, while polling every 1s adds up to 1s latency on new events. At the same time, Redis downtime or `FLUSHALL` must never drop webhooks or block ingestion.
- **Alternatives Considered**:
  - **PostgreSQL `LISTEN/NOTIFY`**: Avoids Redis altogether, but `LISTEN/NOTIFY` does not provide atomic per-second rate-limit counters across API tasks and requires dedicated pinned connections.
  - **Redis as required queue**: Lower DB read load, but breaks zero-loss if Redis restarts without AOF/RDB fsync.
- **Consequences**:
  - **Positive**: Sub-millisecond worker wakeup in normal operation; proven zero-loss when Redis is down or flushed (`redis_down_and_flushed_loses_nothing` in [backend/tests/milestone2.rs](../backend/tests/milestone2.rs)).
  - **Negative**: Fixed-window rate limiting allows up to 2x burst across a 1-second boundary and fails open during a Redis outage (recording `hookrelay_redis_errors_total`).

## 3. Exponential Backoff with Full Jitter

- **Decision**: Retry all retryable error classes (`dns`, `connect`, `tls`, `timeout`, `http_4xx`, `http_5xx`, `other`) up to `max_attempts` (`8`) using `RETRY_SCHEDULE_SECS` (`10,60,300,1800,7200,21600,43200`) with **full jitter** uniformly sampled in `[1s, bound_n]`, honoring `Retry-After` on HTTP `429`/`503` up to `RETRY_AFTER_CAP_SECS` (`21600s`).
- **Context**: When a downstream receiver has an outage and recovers, deterministic retry intervals cause a thundering herd of synchronized retries.
- **Alternatives Considered**:
  - **Deterministic exponential backoff (no jitter)**: All failed deliveries from an outage spike retry at the exact same second.
  - **Equal jitter (`bound/2 + rand(0, bound/2)`)**: Narrows spread compared to full jitter (`[1s, bound_n]`).
  - **Non-retry on `http_4xx`**: Rejected because misconfigured auth/routes (`401`/`404`) during a deploy often recover; operators can inspect `http_4xx` immediately or pause/disable the endpoint.
- **Consequences**:
  - **Positive**: Smoothly spreads retry load across the window while respecting receiver backpressure via `Retry-After`.
  - **Negative**: Retry timing is non-deterministic within `[1s, bound_n]`, and `4xx` client errors still retry unless the endpoint is paused/disabled.

## 4. Standard Webhooks Signing (`whsec_`) with Overlap Rotation

- **Decision**: Implement the Standard Webhooks specification (`webhook-id`, `webhook-timestamp`, `webhook-signature` with `v1,<base64 HMAC-SHA256>` over `"{id}.{timestamp}.{raw_body}"`), using `whsec_<base64>` secrets and multi-secret overlap rotation (`POST /v1/endpoints/{id}/rotate-secret`, default `overlap_secs = 86400`).
- **Context**: Receivers need verifiable authenticity and replay protection without bespoke SDKs, and teams need to rotate compromised or aging secrets without dropping in-flight retries.
- **Alternatives Considered**:
  - **Custom `X-HookRelay-Signature` header**: Forces every receiver to write custom verification glue instead of using off-the-shelf `standardwebhooks` libraries (Node, Python, Go).
  - **Single active secret (immediate cutover)**: Breaks in-flight deliveries or receivers during rotation rollout.
  - **Asymmetric Ed25519**: Avoids storing signing keys in plaintext, but is less widely supported in standard webhook receiver libraries and adds key-distribution complexity.
- **Consequences**:
  - **Positive**: Drop-in compatibility with official `standardwebhooks` libraries (verified by `scripts/verify_standard_webhooks.mjs`) and zero-downtime secret rotation.
  - **Negative**: `endpoint_secrets.secret` is stored in plaintext in PostgreSQL so the worker can compute HMAC-SHA256 signatures. Operators must secure database storage and backups accordingly.

## 5. Strict Tenant Scoping (`404` on Cross-Tenant Access)

- **Decision**: Scope `endpoints`, `events`, `deliveries`, `api_keys`, and SSE streams by `tenant_id` (`NOT NULL` foreign key), authenticate every `/v1/*` request via SHA-256 hashed bearer keys (`hrk_<prefix>_<secret>`) with constant-time comparison (`subtle::ConstantTimeEq`), and return `404 not_found` for any cross-tenant resource lookup.
- **Context**: Multiple teams or environments sharing one HookRelay instance must not be able to read, replay, or even probe the existence of another tenant's UUIDs.
- **Alternatives Considered**:
  - **`403 Forbidden` on cross-tenant UUIDs**: Leaks whether a given UUID exists in another tenant.
  - **PostgreSQL Row-Level Security (RLS) only**: Helpful defense-in-depth, but requires per-transaction `SET LOCAL` session variables on pooled connections and complicates background worker cross-tenant claiming.
  - **Cookie/JWT auth for the console**: Adds token-issuance/CSRF surface; instead, the console authenticates directly with the tenant API key stored in `window.sessionStorage` (cleared on tab close) and enforced by strict nginx CSP headers.
- **Consequences**:
  - **Positive**: Uniform `404 not_found` prevents resource enumeration; `api_keys` store only `prefix` + `key_hash` (never plaintext after creation).
  - **Negative**: `window.sessionStorage` remains readable by same-origin JS if an XSS vulnerability were ever introduced (mitigated by `Content-Security-Policy: script-src 'self'` and text-only rendering in the console).
