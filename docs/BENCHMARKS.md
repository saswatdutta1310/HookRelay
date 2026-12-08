# HookRelay Benchmarks

All numbers below are verbatim output measured by [`tools/bench`](../tools/bench/src/main.rs) against the containerized HookRelay stack (`postgres:16-alpine`, `redis:7`, `hookrelay-backend`, `hookrelay-receiver`) running on Docker Compose on a single machine. No values were hand-edited, extrapolated, or selected across runs.

## Hardware & Software Versions

- **Host OS / Architecture**: `linux/x86_64`
- **CPU**: 16 cores (`12th Gen Intel(R) Core(TM) i7-12650H`)
- **Memory**: `23,657 MiB` RAM
- **Rust toolchain (benchmark runner)**: `rustc 1.100.1 (20ddd0171 2026-11-25)` (`--release`)
- **Commit**: `ff527b9`
- **Services**: `postgres:16-alpine`, `redis:7`, `hookrelay-backend`, `hookrelay-receiver` (`docker-compose.yml` `--profile app`)

## Method & Configuration

- **Runner settings**: `3` full 3-phase passes (`--ingest-requests 1000 --e2e-events 300 --chaos-events 100 --concurrency 16 --runs 3`), reporting the **median** across the 3 runs.
- **Phase 1 (Ingest)**: Sends `1,000` `POST /v1/events` requests at concurrency `16` to an unmatched event type, measuring bearer auth, Redis rate-limit check, JSON validation, and Postgres `events` insert throughput and latency percentiles (`p50`, `p95`, `p99`).
- **Phase 2 (End-to-End Delivery)**: `tools/bench` runs an **in-process HTTP/1.1 keep-alive counting receiver** (`bench-runner:<ephemeral_port>`) on the `hookrelay_default` Docker bridge network, registers an endpoint for it, dispatches `300` events, and waits until all `300` hits arrive and settle in Postgres (`succeeded`).
- **Phase 3 (Chaos Invariant)**: Configures `hookrelay-receiver` (`/r/<name>/config`) with `failure_rate=0.30` and `fail_status=503`, dispatches `100` events, and verifies the zero-loss invariant (`succeeded + dead + blocked == 100` and `in_flight == 0`).
- **Compose overrides during benchmark**:
  - `ALLOW_PRIVATE_TARGETS="false"` (unchanged), `SSRF_ALLOW_HOSTS=receiver,bench-runner`
  - `RATE_LIMIT_PER_SEC=100000` (raised above default `100/s` so Phase 1 saturates ingest instead of benchmarking HTTP `429` rejections)
  - `RETRY_SCHEDULE_SECS=1,1,1,1,1`, `CB_FAILURE_THRESHOLD=50`, `CB_OPEN_SECS=2` (short retry delays so Phase 3 settles to terminal states within seconds)

### Reproducing the Benchmark

```bash
# 1. Start Compose with benchmark rate-limit, allowlist, and fast-retry overrides
RATE_LIMIT_PER_SEC=100000 \
RETRY_SCHEDULE_SECS=1,1,1,1,1 \
CB_FAILURE_THRESHOLD=50 \
CB_OPEN_SECS=2 \
SSRF_ALLOW_HOSTS=receiver,bench-runner \
docker compose --profile app up -d --build --wait

# 2. Provision a benchmark tenant key
BENCH_KEY=$(docker compose --profile app exec -T backend /app/hookrelay admin create-tenant --name bench | awk -F= '/^api_key=/{print $2}')

# 3. Run 3 full passes on the Compose network (in-process Phase 2 receiver reachable via bench-runner)
docker run --rm --network hookrelay_default --name bench-runner \
  -v "$(pwd):/workspace" \
  -v "$HOME/.cargo/registry:/usr/local/cargo/registry:ro" \
  -v /tmp:/tmp \
  -w /workspace \
  -e BASE_URL=http://backend:8080 \
  -e BENCH_API_KEY="$BENCH_KEY" \
  -e RECEIVER_URL=http://receiver:9000 \
  -e TARGET_URL=http://receiver:9000 \
  -e BENCH_INPROCESS_BIND=0.0.0.0:0 \
  -e BENCH_INPROCESS_HOST=bench-runner \
  rust:1-bookworm \
  bash -c 'git config --global --add safe.directory /workspace && cargo run --offline --manifest-path tools/bench/Cargo.toml --target-dir /tmp/bench-compose-target --release -- --ingest-requests 1000 --e2e-events 300 --chaos-events 100 --concurrency 16 --runs 3 --json-out /tmp/hookrelay-bench-compose.json --md-out /tmp/hookrelay-bench-compose.md'

# 4. Tear down or restore default Compose settings
docker compose --profile app down
```

## Measured Output (`tools/bench`)

```markdown
## Benchmark Run Summary

- Generated: `2026-12-08T13:09:58.154357473+00:00`
- Commit: `ff527b9`
- Host: `linux/x86_64` · 16 cores (`12th Gen Intel(R) Core(TM) i7-12650H`) · 23657 MiB RAM
- Rustc: `rustc 1.100.1 (20ddd0171 2026-11-25)`
- Concurrency: `16` · Runs: `3` (reporting median)

### Medians

| Metric | Median |
| --- | --- |
| Ingest throughput | 7849.6 req/s |
| Ingest latency p50 / p95 / p99 | 1.52 ms / 4.16 ms / 5.27 ms |
| End-to-end delivery throughput | 1160.9 deliveries/s |
| Chaos phase elapsed (30% fail, zero lost) | 7.67 s (passed: `true`) |

### Per-Run Details

#### Phase 1: Ingest

| Run | Requests | Succeeded | 429 | Errors | Elapsed (s) | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1000 | 1000 | 0 | 0 | 0.12 | 8334.2 | 1.48 | 2.34 | 25.95 |
| 2 | 1000 | 1000 | 0 | 0 | 0.13 | 7452.6 | 1.63 | 4.16 | 5.14 |
| 3 | 1000 | 1000 | 0 | 0 | 0.13 | 7849.6 | 1.52 | 4.39 | 5.27 |

#### Phase 2: End-to-End Delivery (In-Process Counting Receiver)

| Run | Events | Delivered | In-Process Hits | Elapsed (s) | Throughput (del/s) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 300 | 300 | 300 | 0.25 | 1214.5 |
| 2 | 300 | 300 | 300 | 0.27 | 1097.3 |
| 3 | 300 | 300 | 300 | 0.26 | 1160.9 |

#### Phase 3: Chaos Invariant (30% Failure Rate)

| Run | Events | Succeeded | Dead | Lost | Elapsed (s) | Invariant |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 100 | 100 | 0 | 0 | 7.67 | PASS |
| 2 | 100 | 100 | 0 | 0 | 7.60 | PASS |
| 3 | 100 | 100 | 0 | 0 | 11.58 | PASS |
```

## Limitations

- **Single machine & localhost/bridge networking**: All containers (`backend`, `postgres`, `redis`, `receiver`) and the benchmark runner shared one host and an in-memory Docker bridge network; real production deployments incur WAN RTT, external TLS handshakes, slow/unreliable downstream receivers, and remote Postgres disk/replication latency.
- **Plain HTTP in local Compose**: Phase 2 and Phase 3 targets ran over plain HTTP inside the Docker bridge network (`SSRF_REQUIRE_HTTPS=false`), excluding TLS handshake overhead.
- **Rate limit raised for saturation**: `RATE_LIMIT_PER_SEC` was set to `100000` (default `100`) specifically to avoid saturating the fixed-window rate limiter during Phase 1.
- **Shortened retry schedule for chaos convergence**: Phase 3 used `RETRY_SCHEDULE_SECS=1,1,1,1,1` instead of the multi-hour production default (`10,60,300,1800,7200,21600,43200`).
- **Small sample size & 100ms polling**: `1,000` ingest requests and `300` E2E events complete in under a second (`0.12s–0.27s`), where warm connection pools and the harness's `100ms` `/v1/deliveries` confirmation poll affect variance; do not treat these local figures as production SLA guarantees.
