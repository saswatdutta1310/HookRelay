# HookRelay

HookRelay is a self-hosted webhook delivery gateway and observability console.
Producers `POST` JSON events to HookRelay; the gateway delivers them asynchronously to registered HTTP/HTTPS endpoints (at-least-once delivery), signs every attempt with Standard Webhooks (`whsec_` HMAC-SHA256 + secret rotation overlap), guards outbound connections against SSRF with DNS pinning, protects unhealthy destinations with durable per-endpoint circuit breakers, retries failures with exponential backoff and full jitter, routes exhausted deliveries to a dead-letter state (`dead`) with one-click or bulk replay, and streams live updates via SSE into a React console.

> **Milestone 4 (Multi-Tenancy, Operability & Full Deployment)**: API-key multi-tenancy (`hrk_` SHA-256 bearer keys with `admin` CLI bootstrap and strict `tenant_id` 404 isolation), per-key Redis fixed-window rate limiting (`RATE_LIMIT_PER_SEC`), Prometheus metrics (`GET /metrics`), live OpenAPI 3.1 + Swagger UI (`/openapi.json`, `/docs`), non-root multi-stage Docker Compose deployment (`--profile app`, `--profile observability` Prometheus + Grafana), and reproducible Rust benchmark harness (`tools/bench`).

## Prerequisites

- Docker & Docker Compose (`docker compose`)
- Rust stable toolchain (`cargo`, `rustc`, `rustfmt`, `clippy`)
- Node.js 22+ & `npm`
- `curl` and `python3` (for `./scripts/smoke.sh`)

## Quickstart

### 1. Start PostgreSQL 16 and Redis 7

```bash
docker compose up -d --wait
```

This starts `hookrelay-postgres` (`postgres:16-alpine` on `:5432`) and `hookrelay-redis` (`redis:7` on `:6379`).

### 2. Configure environment variables

```bash
cp .env.example .env
```

Defaults in `.env.example`:

- `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay`
- `BIND_ADDR=0.0.0.0:8080`
- `RUST_LOG=info,hookrelay=debug`
- `REDIS_URL=redis://localhost:6379`
- `WORKER_ENABLED=true`
- `WORKER_CONCURRENCY=16`
- `WORKER_POLL_MS=1000`
- `LEASE_SECS=60`
- `RETRY_SCHEDULE_SECS=10,60,300,1800,7200,21600,43200`
- `RETRY_AFTER_CAP_SECS=21600`
- `ALLOW_PRIVATE_TARGETS=false` (code & `.env.example` default `false`; set `true` only if you want all loopback/private targets allowed; link-local and cloud metadata `169.254.0.0/16`, `fe80::/10` are **always** blocked and DNS pinning remains active)
- `SSRF_ALLOW_HOSTS=receiver` (comma-separated exact hostnames permitted to resolve to loopback/private IPs; used by the Docker Compose `receiver` service)
- `SSRF_ALLOWED_PORTS=80,443`
- `SSRF_REQUIRE_HTTPS=false`
- `CB_FAILURE_THRESHOLD=5`
- `CB_OPEN_SECS=60`
- `CB_MAX_OPEN_SECS=900`
- `SSE_MAX_CLIENTS=100`
- `RATE_LIMIT_PER_SEC=100` (per-API-key fixed-window limit across `/v1/*`, failing open with a warning & metric if Redis is unreachable)
- `METRICS_TOKEN=` (optional bearer token protecting `GET /metrics`; restrict `/metrics` at the network layer in production)

### 3. Full Containerized Stack (Recommended for M4)

Start PostgreSQL, Redis, backend, test receiver, and nginx-served frontend (`http://localhost:3000`):

```bash
docker compose --profile app up -d --build --wait
```

Bootstrap a tenant + initial API key via the CLI (`admin` prints the plaintext key once; there is no unauthenticated admin HTTP surface):

```bash
docker compose exec backend /app/hookrelay admin create-tenant --name demo
```

Add `--profile observability` to also start Prometheus (`:9090`) and Grafana (`:3001`) with a pre-provisioned **HookRelay Operations** dashboard.

### 4. Local Development: Start the Rust backend + worker (`:8080`)

SQLx migrations (`backend/migrations/0001..0007`) run automatically at startup:

```bash
cd backend
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo run
```

Provision a local tenant + key with:

```bash
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo run -- admin create-tenant --name demo
```

For fast local circuit-breaker and dead-letter demos (`CB_OPEN_SECS=10`, ~15s `open -> half_open` recovery, ~8–30s exhaustion into `dead`):

```bash
cd backend
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
REDIS_URL=redis://localhost:6379 \
ALLOW_PRIVATE_TARGETS=true \
CB_FAILURE_THRESHOLD=5 \
CB_OPEN_SECS=10 \
RETRY_SCHEDULE_SECS=2,2,2,2,2,2,2 \
cargo run
```

Verify health:

```bash
curl -i http://localhost:8080/healthz
# -> 200 OK {"status":"ok","redis":"up"}
```

### 4. Start the local test receiver (`:9000`)

```bash
cd tools/receiver
cargo run
```

M1 routes:

- `/ok`, `/status/{code}`, `/slow/{ms}`, `/flaky?p=0.5`, `GET /received`

M2/M3 chaos & signature-verifying receiver routes (CORS enabled):

- `ANY /r/{name}` — behaves per `/r/{name}/config` and records the last 50 requests (including `signature_valid`)
- `GET /r/{name}/config` / `PUT /r/{name}/config` — `{"failure_rate":0.0,"fail_status":500,"latency_ms":0,"signing_secret":null,"reject_invalid":false}`
- `GET /r/{name}/received` / `DELETE /r/{name}/received`

### 5. Start the React console (`:5173`)

Against the live Rust backend on `:8080`:

```bash
cd frontend
npm install
VITE_USE_MOCK=false npm run dev
```

Or run standalone against the built-in in-memory mock (`VITE_USE_MOCK` defaults to enabled when unset):

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173`. See [docs/DEMO_M3.md](docs/DEMO_M3.md) for the Milestone 3 walkthrough (signing, secret rotation, circuit breaker trip/recovery, Attack Lab, and DNS rebinding) or [docs/DEMO.md](docs/DEMO.md) for the Milestone 2 async retry & dead-letter demo.

## Milestone 4 Operability & Multi-Tenancy Capabilities

- **API-Key Multi-Tenancy**: Every `/v1/*` route requires `Authorization: Bearer hrk_<prefix>_<secret>` (constant-time SHA-256 verification). Cross-tenant resource access always returns `404 not_found`. Manage additional keys via `GET/POST /v1/api-keys`, `DELETE /v1/api-keys/{id}` (`409 last_key` prevents revoking the last active key), and `GET /v1/me`.
- **Console Auth & Browser Storage Tradeoff (XSS Note)**: The React console validates your key against `GET /v1/me` and keeps it in `window.sessionStorage` only (never `localStorage`, cookies, or URL query parameters) so credentials clear automatically when the browser tab closes. **Security tradeoff:** any browser storage (`sessionStorage` or `localStorage`) is readable by same-origin JavaScript if an XSS vulnerability occurs. To mitigate XSS exposure, the nginx frontend container enforces a strict `Content-Security-Policy` (`script-src 'self'`, `frame-ancestors 'none'`) in `frontend/nginx.conf`, and the UI renders untrusted webhook payloads/headers strictly as text without `dangerouslySetInnerHTML`.
- **Rate Limiting**: Per-key fixed-window Redis counter (`RATE_LIMIT_PER_SEC=100`) returning `RateLimit-Limit` / `RateLimit-Remaining` and `429 rate_limit_exceeded` with `Retry-After` (fails open when Redis is unreachable).
- **Prometheus Metrics**: `GET /metrics` exposes `hookrelay_http_requests_total`, `hookrelay_http_request_duration_seconds`, `hookrelay_deliveries`, `hookrelay_delivery_attempts_total`, `hookrelay_delivery_attempt_duration_seconds`, `hookrelay_oldest_pending_age_seconds`, `hookrelay_circuits_open`, `hookrelay_worker_in_flight`, `hookrelay_sse_clients`, `hookrelay_rate_limited_total`, and `hookrelay_redis_errors_total`. Restrict `/metrics` at the network layer or set `METRICS_TOKEN`.
- **OpenAPI 3.1 & Swagger UI**: Live specification generated in Rust at `GET /openapi.json` and interactive UI at `GET /docs/`.
- **Benchmarks**: Run `cargo run --manifest-path tools/bench/Cargo.toml --release -- --api-key <hrk_...>` and inspect [docs/BENCHMARKS.md](docs/BENCHMARKS.md). See [docs/DEMO_M4.md](docs/DEMO_M4.md) for the full M4 Compose walkthrough.

## Milestone 3 Endpoints & Console Capabilities

- **Signing & Secret Rotation**: `POST /v1/endpoints/{id}/rotate-secret` (`{"overlap_secs": 86400}`) generates a new `whsec_` secret, sets `expires_at` on prior secrets, and signs every attempt with all non-expired secrets. Cross-check HookRelay's Rust signing and verification bidirectionally against the official `standardwebhooks` library:
  ```bash
  npm --prefix /tmp/sw-check install --no-save standardwebhooks
  node scripts/verify_with_official_lib.mjs
  ```
  (Offline spec-vector fallback without installing `standardwebhooks`: `node scripts/verify_standard_webhooks.mjs`.)
- **SSRF Guard & Attack Lab**: `POST /v1/ssrf/check` (`{"url": "..."}`) performs DNS resolution without connecting and returns per-IP verdicts and categories. Blocked attempts settle in terminal `blocked` state (non-replayable `409 invalid_state`).
- **Circuit Breaker**: Durable per-endpoint circuit state (`closed` / `open` / `half_open`, `POST /v1/endpoints/{id}/circuit/reset`). Held deliveries stay queued without consuming `attempt_count` until a single half-open probe succeeds.
- **Live SSE Stream & Verify Playground**: `GET /v1/stream` (`?endpoint_id=...`) streams `delivery.updated`, `attempt.created`, `endpoint.circuit`, `event.created`, and `resync` events; the UI includes a client-side Web Crypto signature Verify Playground, copy-verify snippets (Node, Python, Go), Attack Lab presets, and live `EventSource` updates with polling fallback.

## Demo Outline

- **Milestone 3 (Secure & Resilient Delivery)**: See [docs/DEMO_M3.md](docs/DEMO_M3.md) for the full live walkthrough (`Postgres 16` + `Redis 7`, `backend` `:8080`, `tools/receiver` `:9000`, and `VITE_USE_MOCK=false` frontend `:5173`):
  1. **Signing & Secret Rotation** — register `/r/demo`, wire `"Use this endpoint's secret"` in **Lab**, verify `signature_valid=true`, rotate the secret with overlap, verify multi-signature headers during overlap, and test in the **Verify Playground** + Node/Python/Go snippets.
  2. **Circuit Breaker Trip & Recovery** — inject `100%` HTTP `503` failures to trip the circuit (`paused` / `open` with live countdown + toast), send events while open (`held: circuit open until ...` with 0 attempts consumed), recover via **Healthy (0%)** half-open probe (`active` / `closed` + toast), and test manual **Reset Circuit**.
  3. **Attack Lab & HTTP 422 Enforcement** — verify all 10 SSRF presets (`localhost`, `127.0.0.1`, `169.254.169.254`, `http://2130706433`, `[::1]`, `[::ffff:127.0.0.1]`, `10.0.0.1`, `100.64.0.1`, `user:pass@host`, `port 22`), inspect `allow_private_targets` and per-IP categories, and trigger HTTP `422` with `"Try to register anyway"`.
  4. **DNS Rebinding Protection** — how single-resolve DNS pinning blocks send-time rebinding to loopback/metadata IPs with terminal `blocked` state (`not retried`, `409 invalid_state` on replay, zero circuit-breaker impact).

- **Milestone 2 (Async Queue, Idempotency & Dead-Letter Replay)**: See [docs/DEMO.md](docs/DEMO.md) for the Milestone 2 walkthrough (`API Healthy` / `Redis up`, `"Send twice"` & `409`, jittered retry countdowns, Delivery Timeline Waterfall, and bulk dead-letter replay).

## End-to-End Smoke Tests

Full Milestone 4 containerized smoke test (multi-tenant isolation, `admin` CLI, `/metrics`, `/openapi.json`, `/docs`, `SSRF_ALLOW_HOSTS=receiver`, signed delivery):

```bash
./scripts/smoke_m4.sh
```

Basic async flow against Postgres, Redis, and a running backend on `:8080`:

```bash
./scripts/smoke.sh
# Optional custom URL: HOOKRELAY_URL=http://127.0.0.1:8080 ./scripts/smoke.sh
```

Full Milestone 3 smoke suite (signing, overlap & 0s rotation, SSRF presets & 422 rejection, circuit trip/hold/recovery):

```bash
./scripts/smoke_m3.sh --spawn-backend
# Or against an already running backend:
HOOKRELAY_URL=http://127.0.0.1:8080 SMOKE_CB_THRESHOLD=5 ./scripts/smoke_m3.sh
```

Full Milestone 2 demo flow (100% `503` -> 8 attempts -> `dead` -> `404`/`409` -> single & bulk replay -> `200 OK`):

```bash
./scripts/smoke_m2.sh --spawn-backend
# Or against an already running backend started with fast RETRY_SCHEDULE_SECS:
HOOKRELAY_URL=http://127.0.0.1:8080 ./scripts/smoke_m2.sh
```

## Quality Gates

### Backend (`backend/`)

```bash
cd backend
cargo fmt --check
cargo clippy --all-targets -- -D warnings
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test
```

### Frontend (`frontend/`)

```bash
cd frontend
npm run lint
npm run typecheck
npm test
npm run build
```

### Test Receiver (`tools/receiver/`)

```bash
cd tools/receiver
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

### Benchmark CLI (`tools/bench/`)

```bash
cd tools/bench
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

## License

[MIT](LICENSE)

## Stopping Services

```bash
docker compose down     # stop containers, preserve hookrelay_pgdata volume
docker compose down -v  # stop containers and wipe database volume
```
