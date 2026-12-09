> Historical document, written when the project was called HookRelay. The project is now Spoolhook; names for headers, key prefix, metrics and images are superseded by docs/MILESTONE_5.md section 1.

# HookRelay (working title): Spec and API Contract, Milestone 1

## Product
A self-hosted webhook delivery gateway and observability console. Producers POST JSON
events; the gateway delivers them to registered webhook URLs, records every attempt,
and shows everything in a React console.
Promises: (1) no silent loss, (2) explainable failures, (3) safe egress (M3),
(4) one-command run, (5) Standard Webhooks signing (M3).
Delivery guarantee: at-least-once. Never claim exactly-once.
Non-goals: inbound webhooks, Kafka/SQS destinations, FIFO ordering, billing.

## Roadmap (build one milestone at a time)
M1 synchronous MVP (THIS) | M2 Redis worker, jittered retries, DLQ and replay,
Idempotency-Key, chaos receiver | M3 Standard Webhooks signing, SSRF guard, circuit
breaker, SSE | M4 API-key tenancy, tests, benchmark, full compose | M5 launch kit.

## Stack
Backend: Rust, axum 0.8.x (route params use {id}, NEVER :id), tokio, sqlx 0.9.x
(features: runtime-tokio, tls-rustls, postgres, uuid, chrono, json, migrate), reqwest
(rustls, redirects disabled), serde, tower-http, tracing. Dynamic SQL strings in sqlx
0.9 must go through sqlx::raw_sql; prefer bind parameters.
Layout in backend/src: main.rs, config.rs, error.rs (AppError implements IntoResponse),
models.rs, routes.rs, services/ (all business logic; handlers stay thin).
DB: PostgreSQL 16. Frontend: React + TypeScript + Vite + Tailwind CSS v4
(@tailwindcss/vite, "@import tailwindcss", NO tailwind.config.js) + lucide-react.

## Conventions both sides rely on
- Backend listens on 0.0.0.0:8080. Frontend dev server proxies /v1 and /healthz to
  http://localhost:8080.
- DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay
  (docker compose service "postgres", 16, same user/password/db). Migrations run at
  backend startup. Backend tests read DATABASE_URL.
- Env: DATABASE_URL, BIND_ADDR (default 0.0.0.0:8080), RUST_LOG.
- JSON everywhere, snake_case, UUID string ids, RFC3339 UTC timestamps.
- Errors: {"error":{"code":"validation_error|bad_request|not_found|internal",
  "message":"...","details":[{"field":"url","message":"..."}]}}
  Status: 422 validation_error, 400 bad_request (malformed JSON), 404 not_found,
  500 internal (never leak SQL text).
- Lists return {"data":[...],"next_cursor":string|null}. Query: limit (default 50,
  max 200), cursor (opaque). Order: newest first.

## Data model (all four tables in M1; tenant_id nullable until M4)
endpoints(id uuid pk, tenant_id uuid null, url text, description text, event_types
  text[] default '{}', status text default 'active' [active|degraded|paused|disabled],
  timeout_ms int default 10000 check 1000..30000, created_at timestamptz)
endpoint_secrets(id, endpoint_id fk, secret text ("whsec_" + base64 of 32 random bytes),
  created_at, expires_at null)
events(id uuid pk, tenant_id null, type text, payload jsonb, sequence bigint null,
  idempotency_key text null, created_at)
deliveries(id uuid pk, event_id fk, endpoint_id fk, state text check in
  ('succeeded','failed') [M2 adds pending|delivering|retrying|dead|blocked],
  attempt_count int, next_attempt_at null, locked_until null, last_error_class text,
  created_at, updated_at)
delivery_attempts(id uuid pk, delivery_id fk, attempt_no int, started_at, duration_ms
  int, http_status int null, error_class text, response_snippet text null (cap 2 KB),
  created_at)
error_class values: none | dns | connect | tls | timeout | http_4xx | http_5xx | other

## Delivery behavior (M1, synchronous inside POST /v1/events)
- One delivery per active endpoint whose event_types is empty or contains the event
  type (exact match). Event + deliveries are created in ONE transaction, then delivered
  concurrently.
- deliver_to_endpoint() is a standalone async function with NO database access, so the
  M2 worker reuses it unchanged.
- Request: POST url, body = {"type":"...","timestamp":"RFC3339","data":{...}}
  Headers: content-type: application/json; user-agent: HookRelay/<version>;
  webhook-id: evt_<event uuid> (stable across retries); webhook-timestamp: unix secs;
  hookrelay-delivery-id: <delivery uuid>; hookrelay-attempt: <n>.
  (webhook-signature arrives in M3.)
- Endpoint timeout_ms applies. Redirects NOT followed. Only http/https. Response read
  capped at 2 KB. Success = any 2xx. A single attempt in M1; state becomes
  succeeded or failed.
- Classification: no response + dns/connect/tls/timeout failure -> that class;
  non-2xx 4xx -> http_4xx; 5xx -> http_5xx; anything else -> other; success -> none.
- No SSRF guard in M1 (arrives in M3). Accept only http/https and reject URLs with
  embedded credentials.

## API (prefix /v1)

GET /healthz -> 200 {"status":"ok"}

POST /v1/endpoints
  req: {"url":"https://example.com/hook","description":"orders","event_types":
  ["order.created"],"timeout_ms":10000}
  rules: url required, http/https, <=2048 chars, no user:pass@; description <=500;
  event_types items match ^[a-zA-Z0-9._-]{1,100}$; timeout_ms 1000..30000.
  201: {"id":"uuid","url":"...","description":"orders","event_types":["order.created"],
  "status":"active","timeout_ms":10000,"created_at":"...","secret":"whsec_..."}
  The secret is returned ONLY in this response, never again, never logged.
GET /v1/endpoints -> 200 {"data":[Endpoint],"next_cursor":null}
GET /v1/endpoints/{id} -> 200 Endpoint | 404
  Endpoint = {id,url,description,event_types,status,timeout_ms,created_at} (no secret)

POST /v1/events
  req: {"type":"order.created","data":{"order_id":"123"}}
  rules: type required ^[a-zA-Z0-9._-]{1,100}$; data required JSON object, <=256 KB.
  201: {"event":{"id","type","data","created_at"},"deliveries":[Delivery]}
  (no matching endpoints -> 201 with "deliveries":[])
GET /v1/events?limit&cursor -> {"data":[EventListItem],"next_cursor"}
  EventListItem = Event + "delivery_counts":{"succeeded":int,"failed":int}
GET /v1/events/{id} -> Event | 404

Delivery = {"id","event_id","endpoint_id","endpoint_url","state":"succeeded|failed",
  "attempt_count":1,"last_http_status":200|null,"last_error_class":"none",
  "last_duration_ms":123,"created_at","updated_at"}
GET /v1/deliveries?event_id&endpoint_id&state&limit&cursor -> {"data":[Delivery],
  "next_cursor"}
GET /v1/deliveries/{id} -> Delivery | 404
GET /v1/deliveries/{id}/attempts -> {"data":[Attempt]} ordered by attempt_no asc
  Attempt = {"id","delivery_id","attempt_no","started_at","duration_ms",
  "http_status":int|null,"error_class","response_snippet":string|null}

## Plain-language failure explanations (frontend copy)
none: Delivered. | dns: The hostname could not be resolved. | connect: Could not
connect (refused or unreachable). | tls: TLS/certificate handshake failed. | timeout:
The endpoint did not respond in time. | http_4xx: The endpoint rejected the request
(client error). | http_5xx: The endpoint failed (server error). | other: Unexpected
error; see the response snippet.

## Milestone 1 Definition of Done
docker compose up -d (Postgres) + cargo run (backend) + npm run dev (frontend) lets a
user register an endpoint, send an event, and inspect every attempt in the console.
All quality gates pass; scripts/smoke.sh verifies the flow; CI is green on main.
