# HookRelay Launch X Thread

Each post below is 280 characters or fewer (character counts verified on the post body). Benchmark metrics use `{{PLACEHOLDER}}` tokens to be filled from [docs/BENCHMARKS.md](../BENCHMARKS.md) before posting.

---

### Post 1 (Hook) — 233 chars
```text
I built HookRelay: an open-source, self-hosted webhook delivery gateway & observability console in Rust, Postgres 16, Redis 7, and React.

One `docker compose` command, no silent loss, and every failure explained in plain language. 🧵
```

### Post 2 (No silent loss) — 236 chars
```text
1/ No silent loss:

`POST /v1/events` commits the event and all fan-out delivery rows in one Postgres transaction before returning 202.

At-least-once delivery (we do NOT claim exactly-once or FIFO). Redis is only a wake-up accelerator.
```

### Post 3 (Explainable failures & retries) — 252 chars
```text
2/ Explainable failures & DLQ replay:

Every attempt records `error_class` (dns, connect, tls, timeout, http_4xx, http_5xx, blocked), status, latency, and a 2 KB response snippet.

Retries use full jitter + `Retry-After`, with single & bulk DLQ replay.
```

### Post 4 (SSRF guard) — 252 chars
```text
3/ Safe egress by default:

Webhook URLs are a classic SSRF vector. HookRelay validates at registration, dry-run (`/v1/ssrf/check`), and send-time using single-resolve DNS pinning.

Loopback, RFC1918, CGNAT, link-local, and 169.254.169.254 are blocked.
```

### Post 5 (Circuit breakers) — 232 chars
```text
4/ Durable circuit breakers:

5 consecutive failures trip the endpoint circuit open (stored in Postgres, not memory).

Queued deliveries stay held without burning `attempt_count`, then a single atomic half-open probe tests recovery.
```

### Post 6 (Standard Webhooks & Console) — 241 chars
```text
5/ Standard Webhooks + live console:

Outbound webhooks are signed with `whsec_` HMAC-SHA256 and support zero-downtime overlap secret rotation.

The React console includes live SSE updates, an Attack Lab, and a client-side Verify Playground.
```

### Post 7 (Multi-tenancy & Benchmarks) — 259 chars
```text
6/ Multi-tenant & measurable:

Scoped by SHA-256 `hrk_` API keys (cross-tenant lookups return 404), Prometheus `/metrics`, Grafana dashboard, and OpenAPI 3.1 `/docs/`.

Local Compose benchmark: {{INGEST_THROUGHPUT}} req/s ingest, {{E2E_THROUGHPUT}} del/s E2E.
```

### Post 8 (CTA & honest caveats) — 240 chars
```text
7/ Try it in 60 seconds:

`git clone https://github.com/saswatdutta1310/HookRelay.git`
`docker compose --profile app up -d --build --wait`

MIT licensed. No third-party audit yet—read the tradeoffs in README & SECURITY.md. Feedback welcome!
```
