# HookRelay

HookRelay is a self-hosted webhook delivery gateway and observability console.
Producers `POST` JSON events to HookRelay; the gateway delivers them asynchronously to registered HTTP/HTTPS endpoints (at-least-once delivery), signs every attempt with Standard Webhooks (`whsec_` HMAC-SHA256 + secret rotation overlap), guards outbound connections against SSRF with DNS pinning, protects unhealthy destinations with durable per-endpoint circuit breakers, retries failures with exponential backoff and full jitter, routes exhausted deliveries to a dead-letter state (`dead`) with one-click or bulk replay, and streams live updates via SSE into a React console.

> **Milestone 3 (Secure & Resilient Delivery)**: Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature` with multi-signature secret rotation), shared-policy SSRF guard (`POST /v1/ssrf/check` + `reqwest::dns::Resolve` pinning + `blocked` terminal state), durable PostgreSQL circuit breakers (`closed`/`open`/`half_open` with single-probe recovery + `POST /v1/endpoints/{id}/circuit/reset`), and live Server-Sent Events (`GET /v1/stream`).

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
- `ALLOW_PRIVATE_TARGETS=true` (`.env.example` sets `true` for local `localhost`/`127.0.0.1` receivers; code default is `false` — link-local and cloud metadata `169.254.0.0/16`, `fe80::/10` are **always** blocked and DNS pinning remains active)
- `SSRF_ALLOWED_PORTS=80,443`
- `SSRF_REQUIRE_HTTPS=false`
- `CB_FAILURE_THRESHOLD=5`
- `CB_OPEN_SECS=60`
- `CB_MAX_OPEN_SECS=900`
- `SSE_MAX_CLIENTS=100`

### 3. Start the Rust backend + worker (`:8080`)

SQLx migrations (`backend/migrations/0001..0006`) run automatically at startup:

```bash
cd backend
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo run
```

For fast local dead-letter demos (~8–30s exhaustion into `dead`):

```bash
cd backend
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
REDIS_URL=redis://localhost:6379 \
RETRY_SCHEDULE_SECS=1,1,1,1,1,1,1 \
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

Open `http://localhost:5173`, register an endpoint such as `http://127.0.0.1:9000/r/demo`, toggle failures on `/r/demo/config`, send an event (optionally with an `Idempotency-Key`), watch jittered retries transition to `dead`, flip `failure_rate` back to `0`, and replay from the console.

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

See [docs/DEMO.md](docs/DEMO.md) for the full step-by-step Milestone 2 recording script using the live stack (`Postgres 16` + `Redis 7`, `backend` `:8080`, `tools/receiver` `:9000`, and `VITE_USE_MOCK=false` frontend `:5173`):

1. **Health, Redis Wake-Up & Queue Stats** — verify `API Healthy`, `Redis up`, `LIVE` badge, and live queue counters from `GET /v1/stats`.
2. **Chaos Receiver Lab & Endpoint Registration** — open **Lab**, register `http://localhost:9000/r/demo` (revealing the one-time `whsec_` secret), and inject `100%` HTTP `503` failures.
3. **Idempotency-Key, "Send twice" & 409 Conflict** — trigger **Send twice** (`#1 HTTP 202` -> `#2 HTTP 200` with `Idempotent-Replayed: true`), then mutate the payload with the same key to inspect the plain-language `HTTP 409` conflict banner.
4. **Live Countdowns, Timeline Waterfall & Receiver Log** — watch `Live 2s` polling and per-row `retry in ...` countdowns, inspect proportional attempt bars, backoff gaps, and the accessible **Text list** toggle in the Delivery Detail drawer.
5. **Dead Letters & Recovery Replay** — watch exhausted attempts land in **Dead letters**, restore **Lab** to **Healthy (0%)**, and recover via single **Replay** or **Replay all dead** with confirmation dialog and preserved attempt history.
6. **Automated Smoke Verification** — run `./scripts/smoke.sh` (and `./scripts/smoke_m2.sh`).

## End-to-End Smoke Tests

Basic async flow against Postgres, Redis, and a running backend on `:8080`:

```bash
./scripts/smoke.sh
# Optional custom URL: HOOKRELAY_URL=http://127.0.0.1:8080 ./scripts/smoke.sh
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

## Stopping Services

```bash
docker compose down     # stop containers, preserve hookrelay_pgdata volume
docker compose down -v  # stop containers and wipe database volume
```
