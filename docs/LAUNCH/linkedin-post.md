# HookRelay Launch LinkedIn Post

> Benchmark medians below are from [docs/BENCHMARKS.md](../BENCHMARKS.md).

---

Webhook delivery looks simple until a receiver goes down, a DNS record rebinds to `169.254.169.254`, or an event silently disappears between your API and a background queue.

I built **HookRelay** — an open-source (MIT), self-hosted webhook delivery gateway and observability console in Rust, PostgreSQL 16, Redis 7, and React/TypeScript — to make outbound webhooks durable, inspectable, and safe to run with one command.

What it does:

- **No silent loss**: `POST /v1/events` writes the event and all fan-out delivery rows in a single PostgreSQL transaction before returning `202 Accepted`. Redis is strictly a wake-up accelerator (`hookrelay:wake`) and fixed-window rate limiter; if Redis goes down or flushes, workers fall back to polling PostgreSQL without dropping events.
- **Honest delivery semantics**: At-least-once delivery with exponential backoff + full jitter and `Retry-After` support. We explicitly do **not** claim exactly-once delivery or FIFO ordering—receivers should deduplicate on the stable `webhook-id` (`evt_<uuid>`) header.
- **Explainable failures & DLQ replay**: Every attempt logs `error_class` (`dns`, `connect`, `tls`, `timeout`, `http_4xx`, `http_5xx`, `blocked`, `other`), HTTP status, duration, and up to 2 KB of response body, with single and bulk dead-letter replay.
- **SSRF guard with DNS pinning**: Validates URLs at registration, in the console Attack Lab (`POST /v1/ssrf/check`), and at send time via a custom `reqwest` DNS resolver so DNS rebinding cannot reach loopback, RFC1918, CGNAT, link-local, or cloud metadata (`169.254.0.0/16`).
- **Durable circuit breakers**: Stored in PostgreSQL (`closed` -> `open` -> single-probe `half_open`) so held deliveries do not burn `attempt_count` while a receiver is down.
- **Standard Webhooks & multi-tenancy**: `whsec_` HMAC-SHA256 signing with overlap secret rotation, strict `tenant_id` scoping (`404` on cross-tenant lookups), live SSE updates, Prometheus `/metrics`, Grafana, and OpenAPI 3.1 `/docs/`.

Local Docker Compose benchmark (`tools/bench`, 3-run medians; single machine, localhost, receiver on the same host):
- Ingest: `8281.5 req/s` (`p99 5.92 ms`)
- End-to-end delivery: `834.8 deliveries/s`
- Chaos test (30% failure rate): `0` lost deliveries in `5.54 s`

HookRelay has not had a third-party security audit, and `endpoint_secrets` are stored in plaintext in Postgres for HMAC signing—both tradeoffs are documented in `README.md` and `SECURITY.md`.

Repo: https://github.com/saswatdutta1310/HookRelay
