# HookRelay Architecture

HookRelay is a single-binary Rust (Axum + Tokio) API and async delivery worker backed by PostgreSQL 16 (durable queue, delivery state, and circuit breakers), Redis 7 (wake-up pub/sub accelerator and fixed-window rate limiter), and a React/TypeScript console served behind nginx.

All diagrams and behaviors below reflect the implementation in `backend/src/` and `frontend/nginx.conf`.

## System Overview

```mermaid
flowchart LR
    Producer["Producer App"] -->|"POST /v1/events\nBearer hrk_..."| Nginx["Nginx :3000\nSPA + CSP + SSE Proxy"]
    Producer -->|"Direct API :8080"| API["HookRelay API (Axum) :8080\nAuth · RateLimit · OpenAPI"]
    Nginx -->|"/v1, /v1/stream, /docs, /healthz"| API
    API -->|"Atomic Tx: events + deliveries"| PG[("PostgreSQL 16\nSource of Truth")]
    API -->|"PUBLISH hookrelay:wake\nINCR/EXPIRE hr:rl:*"| Redis[("Redis 7\nAccelerator & Rate Limit")]
    API -->|"SSE /v1/stream"| Console["React Console\n(sessionStorage auth)"]
    Worker["Worker Pool\n(WORKER_CONCURRENCY=16)"] -->|"SKIP LOCKED Claim & Lease"| PG
    Worker -->|"SUBSCRIBE hookrelay:wake"| Redis
    Worker -->|"SSRF DNS Pinning + HMAC Sign"| Receiver["Target Webhook Receiver"]
    Prom["Prometheus :9090"] -->|"Scrape /metrics"| API
    Grafana["Grafana :3001"] -->|"PromQL"| Prom
```

## 1. Event Ingest (`POST /v1/events`)

Events and their fan-out `deliveries` rows are committed in a single PostgreSQL transaction before `202 Accepted` is returned. Redis wake-up happens after commit and never fails ingest.

```mermaid
sequenceDiagram
    autonumber
    participant P as Producer
    participant A as Axum API (auth + ratelimit)
    participant R as Redis 7
    participant DB as PostgreSQL 16
    participant W as Worker Pool
    participant S as SseHub

    P->>A: POST /v1/events (Bearer hrk_..., optional Idempotency-Key)
    A->>A: SHA-256 + ConstantTimeEq API key check (401 if invalid/revoked)
    A->>R: EVAL fixed-window hr:rl:{api_key_id}:{sec}
    alt Redis reachable & count > RATE_LIMIT_PER_SEC
        A-->>P: 429 rate_limit_exceeded + Retry-After: 1
    else Redis down / error
        Note over A,R: Fail open (warn log + hookrelay_redis_errors_total)
    end
    A->>A: Validate type, data <= 256 KB, Idempotency-Key
    A->>DB: BEGIN TX
    opt Idempotency-Key present
        A->>DB: Check (tenant_id, idempotency_key) + request_hash
        alt Same hash
            DB-->>A: Existing event + deliveries
            A-->>P: 200 OK (Idempotent-Replayed: true)
        else Different hash
            A-->>P: 409 idempotency_conflict
        end
    end
    A->>DB: INSERT INTO events (...)
    A->>DB: SELECT active/degraded/paused endpoints matching event type
    A->>DB: INSERT INTO deliveries (state='pending', max_attempts=8)
    A->>DB: COMMIT TX
    A->>R: Best-effort PUBLISH hookrelay:wake "1"
    R-->>W: Notify sleeping worker loop
    A->>S: Publish event.created & delivery.updated
    A-->>P: 202 Accepted {"event": ..., "deliveries": [...]}
```

## 2. Delivery State Machine

Every delivery starts as `pending` and settles in one of three terminal states: `succeeded`, `dead`, or `blocked`. Only `dead` deliveries can be replayed (`POST /v1/deliveries/{id}/replay` or `POST /v1/deliveries/replay`), which resets them to `pending` while preserving `attempt_count` and prior `delivery_attempts` rows.

```mermaid
stateDiagram-v2
    [*] --> pending: POST /v1/events (fan-out tx)
    pending --> delivering: Worker claim (lease = LEASE_SECS)
    retrying --> delivering: next_attempt_at <= now()
    delivering --> delivering: Lease expired (worker crash recovery)

    delivering --> succeeded: HTTP 2xx (ErrorClass::None)
    delivering --> retrying: Retryable failure & attempt_no < max_attempts
    delivering --> dead: Retryable failure & attempt_no >= max_attempts
    delivering --> blocked: SSRF guard blocks IP/port/rebinding (ErrorClass::Blocked)

    dead --> pending: Replay (POST /v1/deliveries/{id}/replay or bulk replay)
    succeeded --> [*]
    blocked --> [*]
```

## 3. Claim and Lease (`services/worker.rs`)

Workers claim work in batches up to available semaphore permits (`WORKER_CONCURRENCY`, default `16`) using PostgreSQL `FOR UPDATE OF d SKIP LOCKED` with a lease (`LEASE_SECS`, default `60`, minimum `5`). If a worker crashes mid-attempt, `locked_until < now()` allows another worker to recover the expired lease without dropping the delivery.

```mermaid
flowchart TD
    Wake["Wake trigger: Redis hookrelay:wake OR WORKER_POLL_MS (1000ms) tick"] --> Permits["Acquire up to WORKER_CONCURRENCY semaphore permits"]
    Permits --> ClaimClosed["Claim due rows on closed, non-paused endpoints\n(pending/retrying due OR delivering with locked_until < now())\nFOR UPDATE OF d SKIP LOCKED"]
    ClaimClosed --> Remaining{"Remaining permits > 0?"}
    Remaining -- Yes --> ClaimProbe["Claim 1 probe per open/half_open endpoint\nwhere open_until <= now() and !probe_in_flight\nFOR UPDATE OF ep SKIP LOCKED"]
    Remaining -- No --> Execute
    ClaimProbe --> SetHalfOpen["Set endpoint circuit_state='half_open', status='degraded',\ncircuit_probe_in_flight=true; claim 1 delivery"]
    SetHalfOpen --> Execute["Spawn bounded tasks per ClaimedDelivery"]
    Execute --> Lease["Delivery row stays state='delivering', locked_until=now()+LEASE_SECS"]
    Lease --> Attempt["SSRF pinned resolve -> Standard Webhooks sign -> HTTP POST (timeout_ms)"]
    Attempt --> TxOutcome["Single TX: INSERT delivery_attempts + UPDATE deliveries + apply circuit outcome"]
    TxOutcome --> PublishSSE["Publish attempt.created, delivery.updated, endpoint.circuit to SseHub"]
```

## 4. Circuit Breaker (`services/circuit.rs`)

Circuit state is stored on the `endpoints` table in PostgreSQL (`closed`, `open`, `half_open`) so it survives process restarts and Redis flushes. While `open` (or `half_open` with `circuit_probe_in_flight = true`), the worker does not claim that endpoint's deliveries; they remain `pending` or `retrying` without consuming `attempt_count`. Blocked attempts (`ErrorClass::Blocked`) never increment failure counters, and if a probe hits a blocked target it releases `circuit_probe_in_flight` so the endpoint does not wedge.

```mermaid
stateDiagram-v2
    [*] --> closed: Endpoint created (status='active')
    closed --> closed: 2xx resets consecutive_failures=0\nOR failure < CB_FAILURE_THRESHOLD (5)
    closed --> open: consecutive_failures >= CB_FAILURE_THRESHOLD\nstatus='paused', open_until=now()+CB_OPEN_SECS (60s)
    open --> half_open: open_until <= now() & worker claims 1 probe\nstatus='degraded', probe_in_flight=true
    half_open --> closed: Probe succeeds (2xx)\nstatus='active', open_count=0
    half_open --> open: Probe fails (non-2xx / network)\nstatus='paused', open_secs=min(base * 2^open_count, CB_MAX_OPEN_SECS)
    open --> closed: Manual POST /v1/endpoints/{id}/circuit/reset
    half_open --> closed: Manual POST /v1/endpoints/{id}/circuit/reset
```

## 5. Live Stream (`GET /v1/stream`, `services/sse.rs`)

The SSE endpoint uses an in-process `tokio::sync::broadcast` channel (`capacity = 256`) and an atomic client counter bounded by `SSE_MAX_CLIENTS` (default `100`).

```mermaid
sequenceDiagram
    autonumber
    participant C as React Console (fetch SSE)
    participant N as Nginx Proxy
    participant A as Axum /v1/stream
    participant H as SseHub (in-process broadcast)

    C->>N: GET /v1/stream?endpoint_id=... (Authorization: Bearer hrk_...)
    N->>A: Proxy (proxy_read_timeout 3600s, X-Accel-Buffering: no)
    A->>H: try_subscribe() (checks active_clients < SSE_MAX_CLIENTS)
    alt Limit reached
        A-->>C: 503 service_unavailable
    else Subscribed
        A-->>C: : connected (SSE comment)
        loop Broadcast events
            H->>A: SseBroadcastItem (tenant_id, endpoint_ids, event_name, data_json)
            A->>A: Filter by auth.tenant_id and optional endpoint_id
            alt Client kept up
                A-->>C: event: delivery.updated | attempt.created | endpoint.circuit | event.created
            else RecvError::Lagged(skipped)
                A-->>C: event: resync\ndata: {}
                Note over C: Console refetches current state via REST
            end
        end
        loop Every 15s idle
            A-->>C: : keepalive
        end
    end
```

### Current SSE Limits

- **Single-instance in-process broadcast**: `SseHub` uses an in-process `tokio::sync::broadcast` channel (`256` messages); multi-instance SSE fan-out via Redis pub/sub is not implemented.
- **Connection cap**: Up to `SSE_MAX_CLIENTS` (default `100`) concurrent SSE streams per backend instance; additional clients receive `503`.
- **Nginx proxy timeout**: [frontend/nginx.conf](../frontend/nginx.conf) sets `proxy_read_timeout 3600s` and `X-Accel-Buffering: no`, so long-lived idle connections beyond 1 hour are closed by nginx and re-established by the client.
