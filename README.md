<p align="center">
  <img src="docs/images/logo.svg" alt="HookRelay" width="360" />
</p>

# HookRelay

[![CI](https://github.com/saswatdutta1310/HookRelay/actions/workflows/ci.yml/badge.svg)](https://github.com/saswatdutta1310/HookRelay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

HookRelay is a self-hosted webhook delivery gateway and observability console built in Rust, PostgreSQL 16, Redis 7, and React/TypeScript.

> **Note:** HookRelay is an independent open-source project; unrelated projects and services use a similar name.

**The problem:** Ad-hoc `reqwest`/`fetch` webhook loops silently drop events on process restarts, hammer dead endpoints without backoff, leak internal metadata IPs via SSRF, and leave engineers guessing why a delivery failed. **HookRelay** replaces brittle background jobs with a single-binary Rust gateway backed by PostgreSQL durability, DNS-pinned SSRF protection, per-endpoint circuit breakers, Standard Webhooks HMAC-SHA256 signing, and a real-time SSE console.

- **Architecture & Diagrams**: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **Design Decisions**: [docs/DESIGN_DECISIONS.md](docs/DESIGN_DECISIONS.md)
- **Interactive API Docs**: `http://localhost:8080/docs/` (or `http://localhost:3000/docs/` via nginx) · OpenAPI 3.1 JSON: `/openapi.json`
- **Benchmarks**: [docs/BENCHMARKS.md](docs/BENCHMARKS.md) · Runner docs: [tools/bench/README.md](tools/bench/README.md)
- **Live Demo Script (M4)**: [docs/DEMO_M4.md](docs/DEMO_M4.md)
- **Security & Changelog**: [SECURITY.md](SECURITY.md) · [CHANGELOG.md](CHANGELOG.md)

<!-- Add a 10-15s terminal + console demo GIF or screenshot here before posting on X/LinkedIn:
![HookRelay Console Demo](docs/images/demo.gif)
-->

## Five Promises

1. **No silent loss** — Events and fan-out delivery rows are committed in a single PostgreSQL transaction before `POST /v1/events` returns `202 Accepted`. Every delivery settles in a visible terminal state (`succeeded`, `dead`, or `blocked`) with full attempt history and one-click/bulk dead-letter replay.
2. **Explainable failures** — Every failed attempt records its `error_class` (`dns`, `connect`, `tls`, `timeout`, `http_4xx`, `http_5xx`, `blocked`, `other`), optional `error_detail`, HTTP status, duration, and up to 2 KB of response body, surfaced in plain language in the console timeline waterfall.
3. **Safe egress (SSRF guard)** — All endpoint URLs are validated at registration, dry-run (`/v1/ssrf/check`), and send-time via single-resolve DNS pinning. Loopback, RFC1918 private ranges, CGNAT, link-local, cloud metadata (`169.254.0.0/16`, `fe80::/10`), and disallowed ports are blocked by default (`ALLOW_PRIVATE_TARGETS=false`), with explicit exact-hostname overrides (`SSRF_ALLOW_HOSTS`).
4. **One-command run** — `docker compose --profile app up -d --build --wait` starts PostgreSQL, Redis, the Rust API + worker, the nginx-served console, and a local test receiver; add `--profile observability` for Prometheus and Grafana.
5. **Standard Webhooks signing** — Outbound requests are signed with HMAC-SHA256 (`whsec_` secrets, `webhook-id`, `webhook-timestamp`, `webhook-signature`), supporting zero-downtime secret rotation overlap (`POST /v1/endpoints/{id}/rotate-secret`) and verified in the console Verify Playground and `tools/receiver`.

## What Is and Is Not Guaranteed

| Property | Guarantee | Details |
| --- | --- | --- |
| **Delivery semantics** | **At-least-once** | Every accepted delivery for an active/degraded/paused endpoint is persisted in Postgres and retried with exponential backoff + full jitter until `2xx`, exhaustion (`dead`), or SSRF rejection (`blocked`). |
| **Exactly-once delivery** | **Not guaranteed** | Network timeouts or worker lease expirations after a receiver commits can cause duplicate webhook deliveries. **Receivers must be idempotent** using the stable `webhook-id` (`evt_<uuid>`) header. |
| **FIFO ordering** | **Not guaranteed** | Deliveries are claimed concurrently across worker tasks (`WORKER_CONCURRENCY`) and retried independently. Events for the same endpoint can arrive out of order. |
| **Secrets at rest** | **Plaintext signing secrets in Postgres** | `endpoint_secrets.secret` (`whsec_...`) is stored in plaintext in PostgreSQL so workers can compute HMAC-SHA256 signatures; encrypt database storage/backups at rest. Tenant API keys (`api_keys.key_hash`) are SHA-256 hashed and never stored in plaintext. |
| **Region & topology** | **Single region** | Designed for a single-primary PostgreSQL deployment. Multi-region replication and multi-instance SSE fan-out via Redis pub/sub are not implemented. |
| **SSE limits** | **In-process, bounded** | `GET /v1/stream` uses an in-process `tokio::sync::broadcast` channel (`256` events) capped at `SSE_MAX_CLIENTS` (`100` default; excess clients receive `503`). Lagging clients receive a `resync` event to refetch via REST; nginx sets `proxy_read_timeout 3600s` and `X-Accel-Buffering: no`. |
| **Ingest deduplication** | **Best-effort via `Idempotency-Key`** | Sending the same `Idempotency-Key` with the identical payload within a tenant returns `200` with `Idempotent-Replayed: true`; reusing the key with a different payload returns `409 idempotency_conflict`. |
| **Rate-limiter availability** | **Fail-open on Redis outage** | Per-key Redis rate limiting enforces `RATE_LIMIT_PER_SEC` when Redis is reachable and fails open with a warning log + `hookrelay_redis_errors_total` increment if Redis is down. |

## Architecture

```mermaid
flowchart LR
    Producer["Producer App"] -->|"POST /v1/events\nAuthorization: Bearer hrk_..."| Nginx["Nginx Console Proxy :3000\nSPA + CSP + SSE"]
    Producer -->|"Direct API :8080"| API["HookRelay API (Axum) :8080\nAuth · RateLimit · OpenAPI"]
    Nginx -->|"/v1, /v1/stream, /docs, /healthz"| API
    API -->|"Events + Deliveries Tx"| PG[("PostgreSQL 16\nDurable Queue & History")]
    API -->|"Wakeup PUB + Fixed-Window RL"| Redis[("Redis 7")]
    API -->|"SSE /v1/stream"| Browser["React Console\n(sessionStorage auth)"]
    Worker["Async Worker Pool\n(Lease · Retry · Circuit Breaker)"] -->|"Claim & Record Attempts"| PG
    Worker -->|"SUB Wakeup"| Redis
    Worker -->|"SSRF DNS Pinning + HMAC Sign"| Receiver["Webhook Receivers\n(or tools/receiver :9000)"]
    Prom["Prometheus :9090"] -->|"Scrape /metrics"| API
    Grafana["Grafana :3001\nHookRelay Operations"] -->|"PromQL"| Prom
```

## 60-Second Quickstart (Docker Compose)

### Prerequisites

- Docker & Docker Compose (`docker compose`)
- `curl` and `python3` (for smoke scripts)
- Optional for local development without containers: Rust stable toolchain (`cargo`, `rustfmt`, `clippy`) and Node.js 22+ (`npm`)

### 1. Clone and start the application stack (`--profile app`)

```bash
git clone https://github.com/saswatdutta1310/HookRelay.git
cd HookRelay
docker compose --profile app up -d --build --wait
```

Services started:
- **Console UI**: `http://localhost:3000` (nginx reverse proxy)
- **HookRelay API & Swagger UI**: `http://localhost:8080` (`http://localhost:8080/docs/`)
- **Test Receiver**: `http://localhost:9000` (allowlisted via `SSRF_ALLOW_HOSTS=receiver`)
- **PostgreSQL 16** (`:5432`) and **Redis 7** (`:6379`)

Verify health:

```bash
curl -sf http://localhost:8080/healthz
# -> {"status":"ok","redis":"up"}
```

### 2. Create a tenant via the backend CLI

There is no unauthenticated HTTP signup endpoint. Bootstrap your first tenant and API key through the `admin` CLI inside the backend container (the plaintext `hrk_...` key is printed once):

```bash
docker compose --profile app exec backend /app/hookrelay admin create-tenant --name demo
```

### 3. Register an endpoint and send a webhook (CLI or Console)

**Via `curl` (using the `hrk_...` key printed above):**

```bash
export API_KEY="hrk_..."

# Register a webhook endpoint (returns a one-time whsec_ signing secret)
curl -sf -X POST http://localhost:8080/v1/endpoints \
  -H "Authorization: Bearer ${API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"url":"http://receiver:9000/r/demo","event_types":["order.created"]}'

# Send an event (commits event + fan-out deliveries in one Postgres tx before 202)
curl -sf -X POST http://localhost:8080/v1/events \
  -H "Authorization: Bearer ${API_KEY}" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: quickstart-1" \
  -d '{"type":"order.created","data":{"order_id":"ord_101","amount":4900}}'
```

**Via the Console (`http://localhost:3000`):**

1. Open `http://localhost:3000`.
2. Paste the printed `hrk_...` key into **Tenant API Key** and click **Sign in with API Key** (validated via `GET /v1/me`).
3. Register an endpoint such as `http://receiver:9000/r/demo`, wire the one-time `whsec_` secret in **Lab**, and send an event to watch live SSE delivery and signature verification.
4. Click **Docs** in the header (or visit `http://localhost:8080/docs/`) to explore the OpenAPI 3.1 endpoints interactively.

Or use the included `Makefile` shortcuts: `make up`, `make demo` (starts with `docker-compose.demo.yml` and seeds sample deliveries), `make check`, and `make down`.

## Seed demo data

> **Warning — DEMOS ONLY:** `docker-compose.demo.yml` is for **DEMOS ONLY**. It sets one-second retry delays (`RETRY_SCHEDULE_SECS: "1,1,1"`) and a circuit-breaker threshold of `9` (`CB_FAILURE_THRESHOLD: "9"`), which are not sensible production settings. For normal use, run `docker compose --profile app up` without the demo override.

1. Start the stack with the demo override:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.demo.yml --profile app up -d --wait
   ```

2. Run `scripts/demo_seed.sh`:

   ```bash
   ./scripts/demo_seed.sh
   ```

   `scripts/demo_seed.sh` creates a `demo` tenant, registers four demo endpoints, and seeds healthy deliveries, a retried delivery (fails once with `503`, then succeeds), a dead-letter delivery (exhausts retries), and an open circuit breaker. It prints a throwaway `DEMO_API_KEY` (`hrk_...`) **once**—paste that key into the login screen at `http://localhost:3000` to inspect the seeded state.

   If the backend is not running with the demo settings (for example, if started without `docker-compose.demo.yml`), `scripts/demo_seed.sh` fails fast with a clear message.

## Observability Profile (Prometheus & Grafana)

Add `--profile observability` to launch Prometheus (`:9090`) and Grafana (`:3001`) alongside the app stack:

```bash
docker compose --profile app --profile observability up -d --build --wait
```

- **Prometheus (`http://localhost:9090`)**: Scrapes `backend:8080/metrics` every `5s` ([deploy/prometheus.yml](deploy/prometheus.yml)).
- **Grafana (`http://localhost:3001`)**: Pre-provisioned datasource and **HookRelay Operations** dashboard ([deploy/grafana/dashboards/hookrelay.json](deploy/grafana/dashboards/hookrelay.json)) tracking HTTP request rate & p95 latency, delivery states, attempt outcomes & p95 duration, oldest pending age, open circuits, worker in-flight count, SSE clients, rate-limited count, and Redis errors. Anonymous viewer access is enabled for local demos (`GF_ADMIN_PASSWORD` sets the admin password, default `hookrelay-demo`).
- **`/metrics` endpoint**: Exposes Prometheus metrics on `:8080/metrics`. Set `METRICS_TOKEN` in `.env` to require `Authorization: Bearer <token>` on `/metrics` and restrict access at the network layer in production.

## Auth Model & Browser Storage Security

- **Bearer API keys (`hrk_<8-char-prefix>_<base64url-32B>`)**: Every `/v1/*` route (including `GET /v1/stream`) requires `Authorization: Bearer <key>`. The backend computes SHA-256 over the full token and performs constant-time comparison (`subtle::ConstantTimeEq`, with a dummy compare for unknown/malformed prefixes). Unauthenticated or revoked keys receive `401 unauthorized` + `WWW-Authenticate: Bearer`.
- **Tenant isolation**: All endpoints, events, deliveries, attempts, stats, API keys, and SSE streams are strictly scoped to `tenant_id`. Cross-tenant resource lookups always return `404 not_found` (never `403`).
- **Key lifecycle**: Manage keys via `GET /v1/api-keys`, `POST /v1/api-keys` (plaintext key returned once), and `DELETE /v1/api-keys/{id}`. Revoking a tenant's last active key is rejected with `409 last_key`.
- **Rate limiting**: Redis fixed-window counter per key (`RATE_LIMIT_PER_SEC=100` default) returns `RateLimit-Limit` / `RateLimit-Remaining` headers and `429 rate_limit_exceeded` with `Retry-After`.
- **Console storage & XSS tradeoff**: The React console validates the API key via `GET /v1/me` and stores it **only in `window.sessionStorage`** (never `localStorage`, cookies, or URLs) so credentials clear when the tab closes; SSE uses `fetch()` (`Authorization: Bearer`) rather than browser `EventSource`. **XSS tradeoff:** any browser storage (`sessionStorage` or `localStorage`) is readable by same-origin JavaScript if XSS occurs. To mitigate XSS exposure, [frontend/nginx.conf](frontend/nginx.conf) enforces a strict `Content-Security-Policy` (`script-src 'self'`, `frame-ancestors 'none'`) and the console renders untrusted payloads/headers strictly as text without `dangerouslySetInnerHTML`.

## Local Development (Without Containers for App Services)

Start only Postgres 16 and Redis 7, then run the backend, receiver, and Vite dev server locally:

```bash
cp .env.example .env
docker compose up -d --wait

# Terminal 1 — Rust backend + worker (:8080)
cd backend
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
REDIS_URL=redis://localhost:6379 \
SSRF_ALLOW_HOSTS=localhost \
cargo run

# Provision a local key:
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
cargo run --manifest-path backend/Cargo.toml -- admin create-tenant --name demo

# Terminal 2 — Test receiver (:9000)
cargo run --manifest-path tools/receiver/Cargo.toml

# Terminal 3 — React console (:5173) against live backend (or omit VITE_USE_MOCK=false for mock mode)
cd frontend && npm ci && VITE_USE_MOCK=false npm run dev
```

For fast local circuit-breaker and dead-letter demos, add `CB_FAILURE_THRESHOLD=5 CB_OPEN_SECS=10 RETRY_SCHEDULE_SECS=2,2,2,2,2,2,2` when starting `backend`.

## End-to-End Smoke & Verification Scripts

```bash
./scripts/smoke_m4.sh                   # Full Compose M4 smoke (multi-tenant isolation, CLI, /metrics, /openapi.json, /docs, signed delivery)
./scripts/smoke_m3.sh --spawn-backend   # M3 signing, secret rotation, SSRF presets, circuit breaker
./scripts/smoke_m2.sh --spawn-backend   # M2 retries, dead letters, single & bulk replay
./scripts/smoke.sh                      # M1 baseline flow
node scripts/verify_standard_webhooks.mjs
```

## Quality Gates

```bash
# Backend
cd backend && cargo fmt --check && cargo clippy --all-targets -- -D warnings && \
  DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test

# Frontend
cd frontend && npm run lint && npm run typecheck && npm test && npm run build

# Test Receiver
cd tools/receiver && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test

# Benchmark CLI
cd tools/bench && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

## Stopping Services

```bash
docker compose --profile app --profile observability down     # stop containers, keep Postgres/Prom/Grafana volumes
docker compose --profile app --profile observability down -v  # stop containers and wipe volumes
```

## License

[MIT](LICENSE)
