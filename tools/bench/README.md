# `hookrelay-bench`

Standalone Rust benchmark harness for HookRelay (intentionally **not** a workspace member of `backend/`).

## Phases & Invariants

By default, `hookrelay-bench` runs **3 full passes** (`--runs 3`) and reports the **median** across runs:

1. **Phase 1 — Ingest (`POST /v1/events`)**
   Sends `INGEST_REQUESTS` events concurrently (`CONCURRENCY` workers) to an unused event type and measures throughput (`req/s`) and latency percentiles (`p50`, `p95`, `p99` ms).
2. **Phase 2 — End-to-End Delivery (In-Process Counting Receiver)**
   Binds an in-process HTTP/1.1 keep-alive counting receiver on `BENCH_INPROCESS_BIND` (default `127.0.0.1:0`), registers an endpoint at `http://<BENCH_INPROCESS_HOST>:<port>/hook` (default `localhost`), dispatches `E2E_EVENTS`, waits for all hits on the in-process counter and `GET /v1/deliveries`, and reports `deliveries/s`.
3. **Phase 3 — Chaos Invariant (30% Failure Rate)**
   Configures `tools/receiver` (`/r/<name>/config` with `failure_rate=0.30`, `fail_status=503`), dispatches `CHAOS_EVENTS`, polls until all deliveries settle, and enforces the **zero-loss invariant**:
   `succeeded + dead + blocked == CHAOS_EVENTS` and `in_flight == 0` (`lost == 0`).

Each report captures OS, CPU architecture, core count, CPU model, total RAM, `rustc --version`, and `git` commit SHA, and outputs both **Markdown** (stdout and optional `--md-out`) and **JSON** (`--json-out`).

## SSRF Requirement for Local & Docker Runs

HookRelay enforces SSRF protections on all registered endpoint URLs:

- **Local host runs**: The Phase 2 in-process counting receiver listens on `localhost:<ephemeral_port>` and `tools/receiver` listens on `localhost:9000`. Start the backend with either:
  - `SSRF_ALLOW_HOSTS=localhost` (permits `http://localhost:<port>/...`, including ephemeral ports), **or**
  - `ALLOW_PRIVATE_TARGETS=true` (permits loopback/private targets locally; cloud metadata `169.254.0.0/16` remains blocked).
- **Containerized backend (`docker compose --profile app`)**:
  - Set `SSRF_ALLOW_HOSTS=receiver,host.docker.internal` on the `backend` service and pass `--in-process-bind 0.0.0.0:0 --in-process-host host.docker.internal --target-url http://receiver:9000` (with `--add-host=host.docker.internal:host-gateway` on `backend` if running on Linux).
- **Rate limits & fast chaos convergence**: Raise `RATE_LIMIT_PER_SEC` (e.g. `100000`) so Phase 1 measures ingest rather than HTTP `429` responses, and set `RETRY_SCHEDULE_SECS=1,1,1,1,1` + `CB_FAILURE_THRESHOLD=50` so Phase 3 settles within seconds.

## Configuration (Environment Variables & CLI Flags)

CLI flags override environment variables:

| Environment Variable | CLI Flag | Default | Description |
| --- | --- | --- | --- |
| `BASE_URL` (or `HOOKRELAY_URL`) | `--base-url` | `http://localhost:8080` | HookRelay backend base URL |
| `BENCH_API_KEY` (or `HOOKRELAY_API_KEY`) | `--api-key` | *(required)* | Tenant bearer key (`hrk_...`) |
| `RECEIVER_URL` | `--receiver-url` | `http://localhost:9000` | `tools/receiver` control URL for Phase 3 |
| `TARGET_URL` | `--target-url` | `RECEIVER_URL` | URL registered on `/v1/endpoints` for Phase 3 |
| `BENCH_INPROCESS_BIND` | `--in-process-bind` | `127.0.0.1:0` | Listen address for Phase 2 in-process receiver |
| `BENCH_INPROCESS_HOST` | `--in-process-host` | `localhost` | Hostname registered for Phase 2 in-process receiver |
| `INGEST_REQUESTS` | `--ingest-requests` | `1000` | Phase 1 request count per run |
| `E2E_EVENTS` | `--e2e-events` | `300` | Phase 2 event count per run |
| `CHAOS_EVENTS` | `--chaos-events` | `100` | Phase 3 event count per run |
| `CONCURRENCY` | `--concurrency` | `16` | Concurrent worker tasks |
| `BENCH_RUNS` | `--runs` | `3` | Number of 3-phase runs (median reported) |
| `BENCH_JSON_OUT` | `--json-out` | *(none)* | Optional path to write JSON report |
| `BENCH_MD_OUT` | `--md-out` | *(none)* | Optional path to write Markdown report |

## Example Usage

```bash
# Dry run against a local backend (SSRF_ALLOW_HOSTS=localhost) and local tools/receiver
BASE_URL=http://localhost:8080 \
BENCH_API_KEY=hrk_... \
CONCURRENCY=8 \
INGEST_REQUESTS=50 \
E2E_EVENTS=25 \
CHAOS_EVENTS=20 \
cargo run --manifest-path tools/bench/Cargo.toml --release -- \
  --runs 1 \
  --json-out /tmp/bench-dry.json \
  --md-out /tmp/bench-dry.md
```

## Quality Gates

```bash
cd tools/bench
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```
