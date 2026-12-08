# HookRelay Benchmarks

All numbers below were measured by the standalone benchmark CLI ([`tools/bench`](../tools/bench/src/main.rs)) against the containerized HookRelay stack (`postgres:16-alpine`, `redis:7`, `hookrelay-backend`, `hookrelay-receiver`) running on Docker Compose. No values were hand-edited or extrapolated.

## Test Environment & Configuration

- **Hardware / OS**: `linux/x86_64`, 16 cores (`12th Gen Intel(R) Core(TM) i7-12650H`), 23,657 MiB RAM
- **Toolchain**: `rustc 1.100.0 (0ef1bc386 2026-11-09) (Arch Linux rust 1:1.100.0-1)`
- **Benchmark client**: `tools/bench` release build (`--ingest-requests 1000 --e2e-events 300 --chaos-events 100 --concurrency 16 --runs 3`)
- **Backend Compose configuration during benchmark run**:
  - `WORKER_CONCURRENCY=16`
  - `ALLOW_PRIVATE_TARGETS=false`, `SSRF_ALLOW_HOSTS=receiver`
  - `RATE_LIMIT_PER_SEC=100000` (raised above default `100/s` so Phase 1 could saturate ingest rather than benchmark HTTP `429` rejections)
  - `RETRY_SCHEDULE_SECS=1,1,1,1,1` and `CB_FAILURE_THRESHOLD=50`, `CB_OPEN_SECS=2` (short retry delays so Phase 3 converges to terminal states within seconds instead of hours)

## Reproducing the Benchmark

```bash
# 1. Start Compose with benchmark rate-limit and fast-retry overrides
RATE_LIMIT_PER_SEC=100000 \
RETRY_SCHEDULE_SECS=1,1,1,1,1 \
CB_FAILURE_THRESHOLD=50 \
CB_OPEN_SECS=2 \
docker compose --profile app up -d --build --wait

# 2. Provision a benchmark tenant key
BENCH_KEY=$(docker compose exec -T backend /app/hookrelay admin create-tenant --name bench | awk -F= '/^api_key=/{print $2}')

# 3. Run 3 full passes (reporting median)
cargo run --manifest-path tools/bench/Cargo.toml --release -- \
  --api-key "${BENCH_KEY}" \
  --base-url http://localhost:8080 \
  --receiver-url http://localhost:9000 \
  --target-url http://receiver:9000 \
  --ingest-requests 1000 \
  --e2e-events 300 \
  --chaos-events 100 \
  --concurrency 16 \
  --runs 3 \
  --json-out /tmp/hookrelay-bench.json \
  --md-out /tmp/hookrelay-bench.md

# 4. Restore default Compose settings
docker compose --profile app up -d --wait
```

## Measured Output (`tools/bench`)

```markdown
## Benchmark Run Summary

- Generated: `2026-12-08T06:16:58.360861297+00:00`
- Commit: `d40fe15`
- Host: `linux/x86_64` · 16 cores (`12th Gen Intel(R) Core(TM) i7-12650H`) · 23657 MiB RAM
- Rustc: `rustc 1.100.0 (0ef1bc386 2026-11-09) (Arch Linux rust 1:1.100.0-1)`
- Concurrency: `16` · Runs: `3` (reporting median)

### Medians

| Metric | Median |
| --- | --- |
| Ingest throughput | 4434.0 req/s |
| Ingest latency p50 / p95 / p99 | 3.44 ms / 5.49 ms / 7.02 ms |
| End-to-end delivery throughput | 694.6 deliveries/s |
| Chaos phase elapsed (30% fail, zero lost) | 5.42 s (passed: `true`) |

### Per-Run Details

#### Phase 1: Ingest

| Run | Requests | Succeeded | 429 | Errors | Elapsed (s) | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1000 | 1000 | 0 | 0 | 0.23 | 4320.5 | 2.54 | 5.57 | 41.22 |
| 2 | 1000 | 1000 | 0 | 0 | 0.22 | 4526.3 | 3.44 | 5.49 | 7.02 |
| 3 | 1000 | 1000 | 0 | 0 | 0.23 | 4434.0 | 3.63 | 5.05 | 5.47 |

#### Phase 2: End-to-End Delivery

| Run | Events | Delivered | Elapsed (s) | Throughput (del/s) |
| --- | ---: | ---: | ---: | ---: |
| 1 | 300 | 300 | 0.53 | 565.3 |
| 2 | 300 | 300 | 0.41 | 724.7 |
| 3 | 300 | 300 | 0.43 | 694.6 |

#### Phase 3: Chaos Invariant (30% Failure Rate)

| Run | Events | Succeeded | Dead | Lost | Elapsed (s) | Invariant |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 100 | 100 | 0 | 0 | 5.42 | PASS |
| 2 | 100 | 100 | 0 | 0 | 5.38 | PASS |
| 3 | 100 | 99 | 1 | 0 | 13.37 | PASS |
```

## Methodology & Limitations

- **Local Docker bridge network**: Client, backend, PostgreSQL, Redis, and receiver all ran on a single host over loopback/Docker bridge networking; real WAN TLS handshakes and cross-AZ Postgres replication add network RTT not present here.
- **Phase 1 isolates ingest**: Event types in Phase 1 have no matching endpoints so ingest measures authentication, Redis rate-limit check, JSON validation, and Postgres `events` insert latency without fanout writes.
- **Phase 2 & 3 polling granularity**: End-to-end completion time includes the harness's `100ms` polling cadence on `GET /v1/deliveries?endpoint_id=...`, which can add up to `100ms` quantization noise on sub-second runs.
- **Chaos retries**: Phase 3 uses a `1s` max-jitter retry schedule so random 30% failures resolve in seconds while verifying the durability invariant (`succeeded + dead == total`, `0` lost).
