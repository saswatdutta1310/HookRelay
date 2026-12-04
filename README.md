# HookRelay

HookRelay is a self-hosted webhook delivery gateway and observability console.
Producers `POST` JSON events to HookRelay; the gateway delivers them asynchronously to registered HTTP/HTTPS endpoints (at-least-once delivery), retries failures with exponential backoff and full jitter, routes exhausted deliveries to a dead-letter state (`dead`) with one-click or bulk replay, and surfaces deliveries, attempts, and queue stats in a React console.

> **Milestone 2 (Reliable Async Delivery)**: `POST /v1/events` returns `202 Accepted` (with optional `Idempotency-Key` deduplication), PostgreSQL acts as source of truth and work scheduler (`FOR UPDATE SKIP LOCKED` + lease recovery), Redis (`hookrelay:wake`) acts strictly as an optional wake-up accelerator, and a Tokio background worker executes deliveries with jittered exponential backoff and `Retry-After` handling.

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

### 3. Start the Rust backend + worker (`:8080`)

SQLx migrations (`backend/migrations/0001..0005`) run automatically at startup:

```bash
cd backend
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo run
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

M2 chaos receiver routes (CORS enabled):

- `ANY /r/{name}` — behaves per `/r/{name}/config` and records the last 50 requests
- `GET /r/{name}/config` / `PUT /r/{name}/config` — `{"failure_rate":0.0,"fail_status":500,"latency_ms":0}`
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

## End-to-End Smoke Test

With PostgreSQL, Redis, and the backend running on `:8080`:

```bash
./scripts/smoke.sh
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
