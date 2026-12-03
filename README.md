# HookRelay

HookRelay is a self-hosted webhook delivery gateway and observability console.
Producers `POST` JSON events to HookRelay; the gateway delivers them to registered HTTP/HTTPS endpoints (at-least-once delivery), records every attempt with plain-language failure diagnostics, and surfaces deliveries, attempts, events, and endpoints in a React console.

> **Milestone 1 (Synchronous MVP)**: `POST /v1/events` creates the event and matching deliveries in one PostgreSQL transaction, executes one delivery attempt per active matching endpoint concurrently, and records attempt status, duration, error class (`none`, `dns`, `connect`, `tls`, `timeout`, `http_4xx`, `http_5xx`, `other`), and a 2 KB response snippet.

## Prerequisites

- Docker & Docker Compose (`docker compose`)
- Rust stable toolchain (`cargo`, `rustc`, `rustfmt`, `clippy`)
- Node.js 22+ & `npm`
- `curl` and `python3` (for `./scripts/smoke.sh`)

## Quickstart

### 1. Start PostgreSQL 16

```bash
docker compose up -d --wait
```

This starts `hookrelay-postgres` (`postgres:16-alpine`) on port `5432` with user/password/database `hookrelay`.

### 2. Configure environment variables

```bash
cp .env.example .env
```

Defaults in `.env.example`:

- `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay`
- `BIND_ADDR=0.0.0.0:8080`
- `RUST_LOG=info,hookrelay=debug`

### 3. Start the Rust backend (`:8080`)

SQLx migrations (`backend/migrations/0001..0004`) run automatically at startup:

```bash
cd backend
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo run
```

Verify health:

```bash
curl -i http://localhost:8080/healthz
# -> 200 OK {"status":"ok"}
```

### 4. Start the local test receiver (`:9000`, optional)

```bash
cd tools/receiver
cargo run
```

Routes on `http://localhost:9000`:

- `/ok` (`200 OK`)
- `/status/{code}` (arbitrary HTTP status `100..=599`)
- `/slow/{ms}` (delay then `200 OK`)
- `/flaky?p=0.5` (random `500`s with probability `p`)
- `GET /received` (last 50 received requests with headers and body)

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

Open `http://localhost:5173`, register an endpoint (for example `http://127.0.0.1:9000/ok` or `http://127.0.0.1:9000/status/503`), copy the one-time `whsec_` secret, send a test event, and inspect attempt diagnostics in the detail drawer.

## End-to-End Smoke Test

With PostgreSQL and the backend running on `:8080`:

```bash
./scripts/smoke.sh
```

## Quality Gates

### Backend (`backend/`)

```bash
cd backend
cargo fmt --check
cargo clippy --all-targets -- -D warnings
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test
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

## Stopping PostgreSQL

```bash
docker compose down     # stop container, preserve hookrelay_pgdata volume
docker compose down -v  # stop container and wipe database volume
```
