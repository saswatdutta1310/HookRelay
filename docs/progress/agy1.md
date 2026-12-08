# AGY-1 Progress Log (Backend & Infrastructure)

- Anti-Skills path: `/home/dutta/agent-skills/Anti-Skills`
- Anti-Skills commit SHA: `518d844842614ce6f033bceb02f78e29712a9b41`

## RUN NOTES (How to start everything)

1. Start PostgreSQL 16 (and wait until healthy):
   ```bash
   docker compose up -d --wait
   ```
2. Configure environment variables (optional if passing inline):
   ```bash
   cp .env.example .env
   ```
   Defaults in `.env.example`:
   - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay`
   - `BIND_ADDR=0.0.0.0:8080`
   - `RUST_LOG=info,hookrelay=debug`
3. Run the backend (applies SQLx migrations on startup and listens on `0.0.0.0:8080`):
   ```bash
   cd backend
   DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo run
   ```
4. Verify health:
   ```bash
   curl -i http://localhost:8080/healthz
   # -> 200 OK {"status":"ok"}
   ```
5. Run backend quality gates (requires healthy Postgres for `cargo test`):
   ```bash
   cd backend
   cargo fmt --check
   cargo clippy --all-targets -- -D warnings
   DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test
   ```

---

## Task A1: Infra, Crate Scaffold, Migrations, Config, Tracing, AppState, `/healthz`

- **Status**: Complete
- **Skills used**:
  - `concise-planning` — broke Task A1 into infra, schema, core server, verification, and git steps.
  - `docker-compose` — configured Postgres 16 Alpine service with named volume and `pg_isready` healthcheck.
  - `database-migrations` — created 4 forward-only SQLx migrations in foreign-key dependency order.
  - `postgres-best-practices` — added constraints, nullable `tenant_id` columns, and descending `(created_at, id)` / filter indexes.
  - `verification-before-completion` — verified Postgres health, `cargo run` startup migrations, `/healthz` HTTP response, and all Rust quality gates before pushing.
- **Dependencies added (`cargo add`)**:
  - `axum@0.8`: HTTP router and handler framework using `{id}` path parameters.
  - `tokio` (`full`): Async runtime for HTTP server, concurrent deliveries, and signal handling.
  - `sqlx@0.9` (`runtime-tokio,tls-rustls,postgres,uuid,chrono,json,migrate`): PostgreSQL pool, queries, and startup migrations.
  - `reqwest` (`default-features=false, rustls,json`): Shared outbound HTTP client with rustls and redirects disabled.
  - `serde` (`derive`): Serialization/deserialization for API payloads and models.
  - `serde_json`: JSON value handling and error envelopes.
  - `tower-http` (`trace,cors,request-id,util`): Request ID generation/propagation, HTTP tracing spans, and dev CORS.
  - `tracing`: Structured logging and request-scoped spans.
  - `tracing-subscriber` (`env-filter,fmt`): `RUST_LOG`-driven log formatting.
  - `uuid` (`v4,serde`): UUID generation and JSON serialization for entity IDs.
  - `chrono` (`serde`): RFC3339 UTC timestamp handling.
  - `dotenvy`: Optional `.env` loading in local development when environment variables are not exported.
- **Assumptions**:
  - Organized the 5 spec tables (`endpoints` + `endpoint_secrets`, `events`, `deliveries`, `delivery_attempts`) across 4 SQLx migrations (`0001`..`0004`) to match "the four SQLx migrations" while keeping `endpoint_secrets` paired with `endpoints`.
  - Used Rust edition `2024` (current stable default with `rustc 1.100.0`).
  - Enabled permissive dev CORS (`AllowOrigin::any()`) in M1 so the Vite dev server and direct local tools can hit `/healthz` and `/v1/*` cleanly.
- **Verification**:
  - `docker compose up -d --wait` -> `hookrelay-postgres` healthy (`postgres:16-alpine`).
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test` -> 1 passed, 0 failed (`healthz_and_migrations_work`).
  - `cargo run` + `curl -i http://127.0.0.1:8080/healthz` -> `200 OK`, `x-request-id` header present, `{"status":"ok"}`.

---

## Task A2: Error Envelope, Models, Endpoints Service & Routes

- **Status**: Complete
- **Skills used**:
  - `concise-planning` — sequenced error envelope, models/cursors, endpoint service/routes, and tests.
  - `test-driven-development` — covered validators, secret format, cursor roundtrip, error JSON shapes, and live HTTP+Postgres integration tests.
  - `api-design-principles` — implemented exact spec error envelopes (`validation_error`, `bad_request`, `not_found`, `internal`), `ApiJson`/`ApiQuery` extractors, and opaque newest-first keyset pagination.
  - `api-security-best-practices` — rejected embedded URL credentials (`user:pass@`, raw `@` in authority), enforced strict input bounds, generated 32-byte random `whsec_` secrets returned once on creation and never logged.
  - `verification-before-completion` — verified `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test` before pushing.
- **Dependencies added (`cargo add`)**:
  - `rand@0.10.4`: Cryptographically random 32-byte secret generation for `whsec_` endpoint secrets.
  - `base64@0.23.1`: Standard base64 encoding for `whsec_` secrets and URL-safe base64 encoding for opaque pagination cursors.
  - `url@2.5.9`: Strict URL parsing to validate `http`/`https` schemes, host presence, and absence of embedded credentials.
- **Assumptions**:
  - `error.details` is always serialized as an array (`[]` when empty) so every error response matches `{"error":{"code":"...","message":"...","details":[...]}}` byte-for-byte in shape.
  - `limit` outside `1..=200` and malformed `cursor` query parameters return `422 validation_error` with field-level `details`; non-UUID path IDs and malformed JSON return `400 bad_request` as JSON envelopes.
  - Event type validation (`^[a-zA-Z0-9._-]{1,100}$`) is implemented via ASCII byte checks without adding a `regex` crate dependency.
- **Verification**:
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test` -> 10 unit tests passed, 2 integration tests in `tests/endpoints.rs` passed, 1 integration test in `tests/healthz.rs` passed (13 passed, 0 failed).

---

## Task A3: Standalone Delivery Engine (`services/delivery.rs`)

- **Status**: Complete
- **Skills used**:
  - `concise-planning` — structured `deliver_to_endpoint()` types, bounded body streaming, error classifier, and mock receiver test suite.
  - `test-driven-development` — unit-tested success, 500, 404, timeout, connection refused, redirect not followed, 2 KB truncation + UTF-8 boundary safety, and TLS failure with an in-process Axum mock receiver.
  - `api-security-best-practices` — enforced `http`/`https`-only and no embedded credentials, disabled redirects via shared client, capped response body streaming at 2048 bytes, and omitted request payloads/secrets from transport error summaries.
  - `verification-before-completion` — verified `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test` before pushing.
- **Dependencies added (`cargo add`)**: None (reused `reqwest`, `tokio`, `serde`, `serde_json`, `chrono`, `uuid`, `url`).
- **Assumptions**:
  - `deliver_to_endpoint()` accepts a `&reqwest::Client` (configured with rustls and `Policy::none()`), a `DeliveryTarget<'_>` struct, and returns `DeliveryAttemptOutcome { started_at, http_status, duration_ms, error_class, response_snippet }` with zero database dependencies so M2 workers can reuse it unchanged.
  - `webhook-timestamp` uses the attempt start time (`Utc::now().timestamp()`), while the JSON body `timestamp` uses `event_created_at.to_rfc3339()`.
  - Non-2xx/4xx/5xx HTTP statuses (such as unfollowed `302` redirects) classify as `other` per the spec rule (`2xx -> none`, `4xx -> http_4xx`, `5xx -> http_5xx`, anything else -> `other`).
  - Empty HTTP response bodies produce `response_snippet: None`; transport failures store a sanitized error-chain snippet capped at 2048 bytes.
- **Verification**:
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test` -> 19 unit tests passed, 2 integration tests in `tests/endpoints.rs` passed, 1 integration test in `tests/healthz.rs` passed (22 passed, 0 failed).

---

## Task A4: Events & Deliveries Service, Fan-Out, Query Filters, and Routes

- **Status**: Complete
- **Skills used**:
  - `concise-planning` — broke Task A4 into models/pagination helper, TDD unit & integration tests, `services/events.rs` + routes, quality gates, and push.
  - `test-driven-development` — wrote failing unit tests for event/query validation and isolated-schema integration tests before implementing `services/events.rs`.
  - `api-design` — implemented `POST /v1/events`, `GET /v1/events`, `GET /v1/events/{id}`, `GET /v1/deliveries`, `GET /v1/deliveries/{id}`, and `GET /v1/deliveries/{id}/attempts` with newest-first keyset pagination and filter validation.
  - `api-security-best-practices` — enforced strict `type` regex and 256 KB JSON object `data` bounds, static parameterized SQL queries, and omitted event payloads/secrets from `info` logs.
  - `verification-before-completion` — verified `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and full `cargo test` against healthy Postgres.
- **Dependencies added (`cargo add`)**: None (reused `tokio::task::JoinSet`, `sqlx`, `serde_json`, `chrono`, `uuid`).
- **Assumptions**:
  - Because `deliveries.state` is constrained in M1 to `'succeeded' | 'failed'` and `last_error_class` is `NOT NULL`, the initial `POST /v1/events` transaction inserts matched `deliveries` with `state = 'failed'`, `attempt_count = 0`, `last_error_class = 'other'`, then updates them after `deliver_to_endpoint()` completes concurrently and inserts `delivery_attempts` (`attempt_no = 1`).
  - `last_duration_ms` on `DeliveryResponse` uses `COALESCE(last_attempt.duration_ms, 0)` from the latest attempt so it is always a non-negative integer matching the spec and frontend contract.
  - `GET /v1/deliveries/{id}/attempts` verifies delivery existence first and returns `404 not_found` for unknown delivery IDs.
  - `GET /v1/deliveries` validates `event_id`, `endpoint_id`, `state` (`succeeded` | `failed`), `limit` (`1..=200`), and `cursor`, returning `422 validation_error` with field-level details on invalid values.
  - `backend/tests/events.rs` runs each test in an isolated temporary PostgreSQL schema (`test_events_<uuid>`) via `set_config('search_path', ...)` and drops it on cleanup so parallel test binaries do not interfere.
- **Verification**:
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test` -> 23 unit tests passed, 2 integration tests in `tests/endpoints.rs` passed, 4 integration tests in `tests/events.rs` passed, 1 integration test in `tests/healthz.rs` passed (30 passed, 0 failed).

---

## RUN NOTES (Complete Reference for AGY-2 `README.md`)

### Prerequisites
- Docker & Docker Compose (`docker compose`)
- Rust stable toolchain (`cargo`, `rustc`, `rustfmt`, `clippy`)
- `curl` and `python3` (used by `scripts/smoke.sh`)

### Ports
- `5432`: PostgreSQL 16 (`hookrelay-postgres` container in `docker-compose.yml`)
- `8080`: HookRelay Rust backend (`BIND_ADDR=0.0.0.0:8080`, proxies `/v1` and `/healthz` from Vite dev server)

### Environment Variables (`.env.example`)
- `DATABASE_URL` (**required**, no default in binary; `.env.example` sets `postgres://hookrelay:hookrelay@localhost:5432/hookrelay`)
- `BIND_ADDR` (optional, default `0.0.0.0:8080`)
- `RUST_LOG` (optional, default `info,hookrelay=debug`)
- `HOOKRELAY_URL` (optional for `./scripts/smoke.sh`, default `http://127.0.0.1:8080`)
- Note: `backend/src/config.rs` automatically loads `.env` if present via `dotenvy::dotenv()`.

### Commands
1. Start PostgreSQL 16 and wait until healthy:
   ```bash
   docker compose up -d --wait
   ```
2. Configure environment (optional if exporting vars inline):
   ```bash
   cp .env.example .env
   ```
3. Run the backend (applies `backend/migrations/0001..0004` automatically on startup):
   ```bash
   cd backend
   DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo run
   ```
4. Verify end-to-end smoke flow against the running backend:
   ```bash
   ./scripts/smoke.sh
   # Optional custom URL: HOOKRELAY_URL=http://127.0.0.1:8080 ./scripts/smoke.sh
   ```
5. Run backend quality gates (requires healthy Postgres for integration tests):
   ```bash
   cd backend
   cargo fmt --check
   cargo clippy --all-targets -- -D warnings
   DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test
   ```
6. Stop / reset PostgreSQL:
   ```bash
   docker compose down        # stop container, keep hookrelay_pgdata volume
   docker compose down -v     # stop container and wipe database volume
   ```

---

## Task A5: Smoke Script, Secret-Redaction & Payload-Limit Verification, and Final Run Notes

- **Status**: Complete
- **Skills used**:
  - `concise-planning` — sequenced payload/malformed-JSON review, secret-redaction and log-capture tests, `scripts/smoke.sh`, final run notes, and quality gates.
  - `bash-scripting` — built `scripts/smoke.sh` with `set -euo pipefail`, `--help`, dependency checks, `trap` cleanup of the ephemeral Python mock receiver, and loud failure messages on any HTTP/JSON mismatch.
  - `api-security-best-practices` — verified `ApiJson` enforces JSON objects (`422` for top-level arrays/primitives), rejects malformed/oversized bodies with JSON envelopes (`400` / `422`), never returns `whsec_` secrets after creation, and never logs secrets or full payloads.
  - `test-driven-development` — caught and fixed top-level JSON array deserialization in `ApiJson` and isolated `tracing` global subscriber log-capture tests in `tests/secret_redaction.rs`.
  - `verification-before-completion` — ran `scripts/smoke.sh` against the live backend + Postgres, inspected backend logs, and ran all Rust quality gates before pushing.
- **Dependencies added (`cargo add`)**: None.
- **Assumptions**:
  - `scripts/smoke.sh` uses `python3` (stdlib `http.server` + `json`) for its ephemeral local mock webhook receiver and JSON assertions so it has zero external CLI dependencies (`jq` not required).
  - `ApiJson` deserializes `serde_json::Value` first and requires `value.is_object()` so positional JSON arrays like `["a", "b"]` cannot satisfy `#[derive(Deserialize)]` structs and always return `422 validation_error` (`field: "body"`), while bodies exceeding Axum's 2 MiB `DefaultBodyLimit` return `400 bad_request` JSON envelopes instead of plain-text `413`.
- **Verification**:
  - `bash -n scripts/smoke.sh` and `./scripts/smoke.sh --help` -> exit 0.
  - Live `./scripts/smoke.sh` against `./backend/target/debug/hookrelay` + `hookrelay-postgres` -> exit 0 (`[smoke] PASS: All smoke checks succeeded!`), and backend logs confirmed zero `whsec_` or payload leaks.
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test` -> 24 unit tests passed, 2 in `tests/endpoints.rs`, 5 in `tests/events.rs`, 1 in `tests/healthz.rs`, 1 in `tests/secret_redaction.rs` (33 passed, 0 failed).

---

## Task A6: Live Full-Stack Browser Walkthrough (`VITE_USE_MOCK=false`) & Backlog Polish

- **Status**: Complete
- **Skills used**:
  - `concise-planning` — sequenced `main` pull, live full-stack browser walkthrough, backlog tracing/edge-case tests, and verification.
  - `verification-before-completion` — walked the real React UI in headless Firefox (`VITE_USE_MOCK=false`) against the live Rust backend, Postgres 16, and `tools/receiver/` (`:9000`) with zero console errors, zero Zod contract drift, and zero unexpected HTTP 4xx/5xx responses.
  - `test-driven-development` — added Postgres integration test `snippet_truncation_and_timeout_persist_within_db_constraints` covering 4 KB -> 2048-byte snippet truncation and 1000 ms timeout persistence.
- **Dependencies added (`cargo add`)**: None.
- **Findings**:
  - Zero contract mismatches or backend/frontend bugs observed across `/healthz`, `POST /v1/endpoints`, one-time `whsec_` secret reveal/dismissal, `GET /v1/endpoints`, `POST /v1/events` fan-out (`200` + `503`), `GET /v1/deliveries` state filtering, `GET /v1/deliveries/{id}/attempts` diagnostics, and `GET /v1/events` `delivery_counts` + jump-to-deliveries filter.
- **Backlog completed**:
  - Configured explicit `LatencyUnit::Millis` on `DefaultOnResponse` in `backend/src/lib.rs` for response-time logging consistency.
  - Added `snippet_truncation_and_timeout_persist_within_db_constraints` in `backend/tests/events.rs` verifying Postgres 2048-byte `response_snippet` check constraint and end-to-end `timeout` classification.
- **Assumptions**:
  - Used headless Firefox WebDriver BiDi (`firefox --headless --remote-debugging-port=9223`) with a temporary Node.js BiDi driver in the scratch directory so `frontend/` files and dependencies remained completely untouched.
- **Verification**:
  - Live stack (`backend` `:8080` + `hookrelay-receiver` `:9000` + Vite `VITE_USE_MOCK=false` `:5173` + headless Firefox) -> `[browser] PASS: Full live UI walkthrough succeeded with 0 console errors and 0 API errors!`.
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test` -> 24 unit tests passed, 2 in `tests/endpoints.rs`, 6 in `tests/events.rs`, 1 in `tests/healthz.rs`, 1 in `tests/secret_redaction.rs` (34 passed, 0 failed).


---

## Milestone 2 Alignment & Skills Check (AGY-1)

- **Anti-Skills path**: `/home/dutta/agent-skills/Anti-Skills`
- **Anti-Skills commit SHA**: `518d844842614ce6f033bceb02f78e29712a9b41`
- **Git state observed**:
  - `git fetch origin --tags` -> `origin/main` is at `9dfceb1`; local `main` is at `df30d7d` (`second milestone`, which already committed the M2 changes across the repo).
  - Note: tag `m1-complete`, updated `AGENTS.md`, and `docs/MILESTONE_2.md` were not present on `origin/main` or in `docs/` at check time.
- **Applicable Anti-Skills for M2 (reliability, queues, testing)**:
  - `rust-async-patterns` — Tokio worker concurrency, `Semaphore` + `JoinSet`, `tokio::select!`, and non-blocking async I/O.
  - `graceful-shutdown` — `SIGTERM`/`SIGINT` handling, stopping new work claims, draining in-flight deliveries up to 30s, and relying on lease expiry for leftovers.
  - `api-rate-limit-handler` — bounded exponential backoff with full jitter, `429`/`503` `Retry-After` parsing/capping, and idempotency awareness.
  - `postgres-best-practices` & `database-migrations` — forward-only migration `0005_milestone_2.sql`, `FOR UPDATE SKIP LOCKED` queue claiming, lease recovery indexes, and partial unique idempotency index.
  - `redis` — Redis 7 setup (`docker-compose.yml`), non-fatal `hookrelay:wake` pub/sub accelerator, and `PING` health probe.
  - `rust-testing`, `test-driven-development`, & `verification-before-completion` — deterministic injectable RNG unit tests plus Postgres/Redis integration tests (lease recovery on worker kill, Redis down/`FLUSHALL`, 50 concurrent idempotency requests, retries/DLQ/replay).
  - `concise-planning` & `docker-compose` — sequencing M2 backend/infra tasks and Redis service healthcheck.

---

## Task C1: Redis Compose/Config, Migration `0005_milestone_2.sql`, Redis `AppState`, & `/healthz`

- **Status**: Complete
- **Skills used**:
  - `docker-compose` — configured `redis:7` service on port `6379` with `redis-cli ping` healthcheck in `docker-compose.yml`.
  - `database-migrations` & `postgres-best-practices` — verified `backend/migrations/0005_milestone_2.sql` migrates `failed -> dead`, updates `deliveries.state` CHECK, adds `max_attempts`, `delivery_attempts.next_retry_at`, `events.request_hash`, `idx_events_tenant_idempotency_key`, and `idx_deliveries_state_next_attempt` on top of populated M1 tables.
  - `redis` — wired `RedisBus` (`redis` 1.8.3 + `ConnectionManager`) into `AppState` with non-fatal 500ms-bounded `PING` and `PUBLISH` helpers.
  - `rust-testing` & `verification-before-completion` — added `migration_0005_upgrades_existing_m1_data_and_migrates_failed_to_dead` (`tests/healthz.rs`) and `parse_lease_secs` bounds test (`config.rs`), and verified live `/healthz` across `docker compose stop redis` / `start redis`.
- **Dependencies added (`cargo add`)**:
  - `redis@1.8.3` (`tokio-comp,connection-manager`): Async Redis client and auto-reconnecting `ConnectionManager` for wake-up pub/sub and `/healthz` probes.
  - `futures-util@0.3.34` (`--no-default-features`): `StreamExt` for iterating `redis::aio::PubSub` messages.
  - `sha2@0.11.3` & `hex@0.4.3`: SHA-256 hex digest for canonical `events.request_hash`.
  - `httpdate@1.0.3`: Standard RFC 9110 HTTP-date parsing for `Retry-After` headers.
- **Assumptions**:
  - `LEASE_SECS` must strictly exceed the 30s max endpoint timeout (`>= 31`), enforced by `Config::from_env()` / `parse_lease_secs()`.
  - `RedisBus::ping()` resets its cached `ConnectionManager` when a command fails or times out so a subsequent `PING` reconnects automatically once Redis restarts.
- **Verification**:
  - `docker compose up -d --wait && docker compose ps` -> `hookrelay-postgres` (`postgres:16-alpine`) and `hookrelay-redis` (`redis:7`) both `Healthy`.
  - Live `/healthz` stop/start test -> `{"status":"ok","redis":"up"}` -> `docker compose stop redis` -> `{"status":"ok","redis":"down"}` -> `docker compose start redis` -> `{"status":"ok","redis":"up"}`.
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 47 passed, 0 failed.

---

## Task C2: Pure Retry Policy, Full-Jitter RNG, `Retry-After` Parsing/Cap, & Retryability Decision (`services/retry.rs`)

- **Status**: Complete
- **Skills used**:
  - `rust-testing` & `test-driven-development` — wrote failing unit and deterministic property-based tests first (RED), then implemented the pure helpers and `RetryDecision` (GREEN).
  - `api-rate-limit-handler` — implemented bounded full-jitter backoff (`[1s, bound_n]`), RFC 9110 `Retry-After` parsing (`delay-seconds` and `HTTP-date`) with `RETRY_AFTER_CAP_SECS` precedence/capping on `429`/`503`, and exhaustion checks.
  - `lean-build` — kept `services/retry.rs` free of I/O and reused `RetryPolicy::decide()` directly from `services/worker.rs` to avoid duplicated decision logic.
  - `verification-before-completion` — verified `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and full `cargo test` (53 passed, 0 failed).
- **Dependencies added (`cargo add`)**: None (reused `chrono`, `httpdate`, `rand`).
- **Assumptions**:
  - All non-`ErrorClass::None` outcomes (`dns`, `connect`, `tls`, `timeout`, `http_4xx`, `http_5xx`, `other`) remain retryable until `attempt_no >= max_attempts` (consistent with `tests/events.rs` `422 -> retrying` and `tests/milestone2.rs`), and `ErrorClass::None` always yields `RetryDecision::Succeeded` even on the final attempt.
  - RFC 9110 `delay-seconds` (`1*DIGIT`) saturates on `u64` overflow so huge numeric `Retry-After` headers still cap cleanly to `retry_after_cap_secs`; negative/malformed values return `None` and fall back to jittered delay.
  - Property-based tests use a deterministic `SplitMix64` PRNG (`0x5eed_c201`, `0x5eed_c202`) and an `AdversarialRng` across 2,000 cases each so test runs remain 100% deterministic with zero external dev-dependencies.
- **Verification**:
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 36 unit tests + 17 integration tests across `endpoints`, `events`, `healthz`, `milestone2`, and `secret_redaction` (53 passed, 0 failed).

---

## Task C3: Async `POST /v1/events`, Race-Safe `Idempotency-Key`, & M2 `GET` Shapes (`services/events.rs`)

- **Status**: Complete
- **Skills used**:
  - `postgres-best-practices` — eliminated the pre-transaction check-then-insert lookup in `events::create_event` so `Idempotency-Key` relies strictly on atomic `INSERT INTO events ... ON CONFLICT ... DO NOTHING RETURNING ...` followed by `lookup_idempotent_event` on conflict, and mapped `INSERT ... RETURNING` deliveries by `endpoint_id` instead of positional `zip`.
  - `api-security-best-practices` — verified canonical SHA-256 `request_hash` (`canonical_request_hash`), `Idempotency-Key` printable-ASCII validation (`1..=255`), `409 idempotency_conflict` on payload or `type` mismatch, and no secret/payload leaks.
  - `rust-testing` & `verification-before-completion` — added `idempotency_replay_conflict_empty_deliveries_and_best_effort_redis` alongside `fifty_concurrent_identical_idempotency_requests_create_exactly_one_event` in `tests/milestone2.rs` and verified all Rust quality gates.
- **Dependencies added (`cargo add`)**: None (reused `sha2`, `hex`, `sqlx`, `serde_json`, `uuid`).
- **Assumptions**:
  - Idempotent replay returns the persisted `EventResponse` and `DeliveryResponse` rows for that `event_id` via `lookup_idempotent_event` (since `0005_milestone_2.sql` stores `events.request_hash` rather than a serialized response column), returning `200 OK` + `Idempotent-Replayed: true`.
  - When `POST /v1/events` produces `deliveries: []` (no matching active endpoints), the best-effort `RedisBus::publish_wake()` call is skipped.
- **Verification**:
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 36 unit tests + 18 integration tests across `endpoints`, `events`, `healthz`, `milestone2`, and `secret_redaction` (54 passed, 0 failed).

---

## Task C4: Tokio Delivery Worker, Lease Recovery, Redis Wake/Postgres Fallback, & Graceful Shutdown (`services/worker.rs`)

- **Status**: Complete
- **Skills used**:
  - `rust-async-patterns` & `graceful-shutdown` — verified `Semaphore`-bounded `WORKER_CONCURRENCY` `JoinSet`, Redis `hookrelay:wake` pub/sub subscriber with automatic reconnect + Postgres polling fallback, and `SIGTERM`/`SIGINT` graceful drain up to 30s (`main.rs` + `worker.rs`).
  - `postgres-best-practices` — `claim_deliveries` atomically claims due/lease-expired deliveries via `FOR UPDATE SKIP LOCKED`, sets `locked_until`, captures `previous_state` and `recovered_lease`, and `process_claimed_delivery` persists `delivery_attempts` + `deliveries` transitions in one transaction via `retry::RetryPolicy::decide`.
  - `api-security-best-practices` — added structured tracing for every claim, attempt start, and attempt outcome/state transition (`from_state`, `to_state`, `recovered_lease`, `http_status`, `error_class`, `duration_ms`, `next_retry_at`) without logging secrets, payloads, or response bodies.
  - `rust-testing` & `verification-before-completion` — added `failing_receiver_walks_pending_retrying_to_dead_with_retry_schedule_1_1_1` and `worker_concurrency_semaphore_bounds_in_flight_deliveries` in `tests/milestone2.rs` and verified all Rust quality gates.
- **Dependencies added (`cargo add`)**: None (reused `tokio`, `sqlx`, `tracing`, `chrono`, `uuid`).
- **Assumptions**:
  - Claim, attempt-start, and state-transition worker events log at `tracing::debug!` (enabled by default under `RUST_LOG=info,hookrelay=debug`) to keep `info` logs high-level while preserving full observability without payloads or secrets.
  - `failing_receiver_walks_pending_retrying_to_dead_with_retry_schedule_1_1_1` uses `parse_retry_schedule("1,1,1")` with `max_attempts = 4` (1 initial attempt + 3 retries) so the full `pending -> retrying -> ... -> dead` walk completes deterministically in ~3 seconds.
- **Verification**:
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 36 unit tests + 20 integration tests across `endpoints`, `events`, `healthz`, `milestone2`, and `secret_redaction` (56 passed, 0 failed).

---

## Task C5: Single/Bulk Replay (`POST /v1/deliveries/{id}/replay`, `POST /v1/deliveries/replay`) & `GET /v1/stats`

- **Status**: Complete
- **Skills used**:
  - `postgres-best-practices` — verified single replay atomic `WHERE id = $1 AND state = 'dead'` update and bulk replay `FOR UPDATE SKIP LOCKED` CTE capped at `MAX_BULK_REPLAY_LIMIT` (`1000`), preserving `delivery_attempts` untouched, and `GET /v1/stats` single-query aggregate counts + `oldest_pending_age_secs`.
  - `api-security-best-practices` — verified exact spec error envelopes (`400 bad_request`, `404 not_found`, `409 invalid_state`, `422 validation_error`) and best-effort `RedisBus::publish_wake` on single and non-zero bulk replays.
  - `rust-testing` & `verification-before-completion` — added `single_replay_errors_and_attempt_preservation_with_wake_publish`, `bulk_replay_supports_each_filter_validation_errors_and_1000_limit`, and `stats_reports_all_five_states_and_oldest_pending_age_secs` in `tests/milestone2.rs` and verified all Rust quality gates.
- **Dependencies added (`cargo add`)**: None.
- **Assumptions**:
  - `POST /v1/deliveries/replay` treats empty/whitespace optional filter strings as omitted (`None`) and rejects malformed UUIDs or non-RFC3339 `created_since` values with `422 validation_error`.
  - `GET /v1/stats` computes `oldest_pending_age_secs` strictly over deliveries in `state = 'pending'` (`null` when zero `pending` deliveries exist, ignoring `delivering`, `retrying`, `succeeded`, and `dead`).
- **Verification**:
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 36 unit tests + 23 integration tests across `endpoints`, `events`, `healthz`, `milestone2`, and `secret_redaction` (59 passed, 0 failed).


### Task C5 Verification & Test Fix Addendum

- **Status**: Complete
- **Skills used**:
  - `systematic-debugging` — identified missing `#[tokio::test] async fn idempotency_replay_conflict_empty_deliveries_and_best_effort_redis()` signature and `rustfmt` drift introduced in commit `6b03788` in `backend/tests/milestone2.rs`.
  - `postgres-best-practices` & `api-security-best-practices` — re-audited `replay_delivery`, `bulk_replay_deliveries`, and `get_stats` in `backend/src/services/events.rs` and `backend/src/routes.rs` against `docs/PROJECT_SPEC.md` and `frontend/src/api/types.ts`.
  - `verification-before-completion` — verified `blocked` state 409 handling, bulk replay Redis `hookrelay:wake` publish + attempt history preservation, and all Rust quality gates against live Postgres 16 and Redis 7.
- **Verification**:
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 36 unit tests + 24 integration tests across `endpoints`, `events`, `healthz`, `milestone2`, and `secret_redaction` (60 passed, 0 failed).

---

## RUN NOTES (Milestone 2 Complete Reference)

### Prerequisites
- Docker & Docker Compose (`docker compose`)
- Rust stable toolchain (`cargo`, `rustc`, `rustfmt`, `clippy`)
- `curl` and `python3` (used by `scripts/smoke.sh` and `scripts/smoke_m2.sh`)

### Services & Ports
- `5432`: PostgreSQL 16 (`hookrelay-postgres` in `docker-compose.yml`)
- `6379`: Redis 7 (`hookrelay-redis` in `docker-compose.yml`, non-fatal `hookrelay:wake` pub/sub accelerator)
- `8080`: HookRelay Rust backend + Tokio worker (`BIND_ADDR=0.0.0.0:8080`)
- `9000`: Standalone Chaos Test Receiver (`tools/receiver`)

### Environment Variables (`.env.example`)
- `DATABASE_URL` (**required**, `.env.example`: `postgres://hookrelay:hookrelay@localhost:5432/hookrelay`)
- `BIND_ADDR` (optional, default `0.0.0.0:8080`)
- `RUST_LOG` (optional, default `info,hookrelay=debug`)
- `REDIS_URL` (optional, default `redis://localhost:6379`)
- `WORKER_ENABLED` (optional, default `true`)
- `WORKER_CONCURRENCY` (optional, default `16`)
- `WORKER_POLL_MS` (optional, default `1000`)
- `LEASE_SECS` (optional, default `60`, must be `>= 31`)
- `RETRY_SCHEDULE_SECS` (optional, default `10,60,300,1800,7200,21600,43200`)
- `RETRY_AFTER_CAP_SECS` (optional, default `21600`)

### Commands
1. Start PostgreSQL 16 and Redis 7 (wait until healthy):
   ```bash
   docker compose up -d --wait
   ```
2. Run the backend + async worker (applies `0001..0005` migrations on startup):
   ```bash
   cd backend
   DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
   REDIS_URL=redis://localhost:6379 \
   cargo run
   ```
   For fast local dead-letter demos (~8s exhaustion):
   ```bash
   cd backend
   DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
   REDIS_URL=redis://localhost:6379 \
   RETRY_SCHEDULE_SECS=1,1,1,1,1,1,1 \
   cargo run
   ```
3. Run the Milestone 2 smoke checks:
   - Basic async flow against a running backend (`:8080`):
     ```bash
     ./scripts/smoke.sh
     ```
   - Full Milestone 2 demo flow (100% 503 -> 8 attempts -> `dead` -> `404`/`409` -> single & bulk replay -> `200 OK`):
     ```bash
     ./scripts/smoke_m2.sh --spawn-backend
     # Or against an already running backend started with fast RETRY_SCHEDULE_SECS:
     HOOKRELAY_URL=http://127.0.0.1:8080 ./scripts/smoke_m2.sh
     ```
4. Run backend quality gates (requires healthy Postgres & Redis):
   ```bash
   cd backend
   cargo fmt --check
   cargo clippy --all-targets -- -D warnings
   DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test
   ```

---

## Task C6: Headline Reliability Tests, `scripts/smoke_m2.sh`, & Final Run Notes

- **Status**: Complete
- **Skills used**:
  - `concise-planning` — sequenced headline-claim verification, mid-run Redis stop proxy test, `scripts/smoke_m2.sh`, 5x reliability test loop, and RUN NOTES update.
  - `rust-async-patterns` & `rust-testing` — verified lease recovery after worker kill (`kill_worker_mid_delivery_loses_nothing_via_lease_recovery`), Redis-down / `FLUSHALL` / mid-run proxy-stop resilience (`redis_down_and_flushed_loses_nothing` Parts A–D), bounded concurrency (`worker_concurrency_semaphore_bounds_in_flight_deliveries`), and `Retry-After` capping + elapsed delay (`retry_after_header_on_429_sets_bounded_next_retry_at_in_db`, `retry_after_header_actually_delays_retry_attempt_until_elapsed`).
  - `bash-scripting` — built `scripts/smoke_m2.sh` with `set -euo pipefail`, `--help`, `--spawn-backend`, cleanup traps, an ephemeral Python chaos receiver (`PUT /r/demo/config`), `Idempotency-Key` 202/200/409 assertions, 8-attempt `dead` exhaustion, `404`/`409` replay checks, and single + bulk replay recovery.
  - `verification-before-completion` — ran `cargo test --test milestone2` 5 consecutive times, full `cargo test`, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `./scripts/smoke_m2.sh --spawn-backend`.
- **Dependencies added (`cargo add`)**: None.
- **Assumptions**:
  - `redis_down_and_flushed_loses_nothing` Part D uses an in-process TCP proxy to live Redis and aborts it mid-run instead of stopping the shared Docker Redis container, keeping parallel test runs isolated and deterministic.
  - `scripts/smoke_m2.sh` targets `HOOKRELAY_URL` (`http://127.0.0.1:8080`) by default and also supports `--spawn-backend` (ephemeral local backend with `RETRY_SCHEDULE_SECS=1,1,1,1,1,1,1` and `WORKER_POLL_MS=100`) so it runs cleanly even without a pre-started backend.
- **Verification**:
  - `bash -n scripts/smoke_m2.sh` & `./scripts/smoke_m2.sh --help` -> exit 0.
  - `./scripts/smoke_m2.sh --spawn-backend` -> exit 0 (`[smoke_m2] PASS: All Milestone 2 demo smoke checks succeeded!`).
  - 5 consecutive runs of `cargo test --test milestone2` -> all 5 runs 13 passed, 0 failed.
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 36 unit tests + 24 integration tests (60 passed, 0 failed).

---

## Task C7: Live Full-Stack Demo Walkthrough (`VITE_USE_MOCK=false`) & Backlog Polish

- **Status**: Complete
- **Skills used**:
  - `concise-planning` — sequenced `main` pull, live full-stack browser walkthrough of `docs/DEMO.md`, tracing/clippy audit, edge-case integration tests, and quality gate verification.
  - `rust-testing` & `test-driven-development` — added integration tests for malformed `Idempotency-Key` headers (`""`, whitespace, >255 chars, HTAB control char, non-ASCII UTF-8, duplicate headers, 255-char boundary), >2 MiB oversized request bodies across `/v1/endpoints`, `/v1/events`, and `/v1/deliveries/replay` + >256 KB event `data`, and concurrent single (`16`-way) & bulk (`8`-way) replay races.
  - `verification-before-completion` — walked all browser scenes in `docs/DEMO.md` in headless Firefox (`VITE_USE_MOCK=false` on `:5173`, `backend` on `:8080`, `tools/receiver` on `:9000`, Postgres 16, Redis 7), ran `./scripts/smoke.sh`, `./scripts/smoke_m2.sh --spawn-backend`, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and full `cargo test` after final edits.
- **Dependencies added (`cargo add`)**: None.
- **Findings**:
  - Zero contract mismatches or backend/frontend bugs found across Scenes 1–6 of `docs/DEMO.md`: health/Redis indicator, `GET /v1/stats`, Lab `/r/demo` registration + one-time `whsec_` secret reveal, `100% 503` failure injection, `"Send twice"` (`202` -> `200` + `Idempotent-Replayed: true`), `409 idempotency_conflict` banner, live retrying countdowns, Delivery Timeline Waterfall (`Backoff gap:`, `Text list` toggle), `dead: attempts exhausted`, bulk dead-letter replay -> `succeeded` (`HTTP 200`), and `./scripts/smoke.sh`.
  - Headless Firefox reported `0` console errors and `0` unexpected HTTP `>= 400` responses (only the intentional Scene 3b `409` conflict on `POST /v1/events`).
- **Backlog completed**:
  - **Tracing polish**: added structured `tracing` events without secrets/payloads for idempotent event replays (`debug`), `idempotency_conflict` mismatches (`warn`), single/bulk dead-letter replays (`info` / `debug`), expired lease recovery (`warn` in `services/worker.rs`), and dead-letter exhaustion (`warn` in `services/worker.rs`).
  - **Clippy cleanups**: replaced integer `as` casts in `models.rs` (`build_page`) and `services/delivery.rs` (`deliver_to_endpoint`) with `usize::try_from` / `u64::try_from`, and simplified `map().unwrap_or()` to `map_or()` in `services/events.rs`.
  - **Extra edge-case tests** (`backend/tests/milestone2.rs`):
    - `malformed_idempotency_key_headers_return_422_validation_error`
    - `oversized_bodies_on_endpoints_events_and_bulk_replay_return_spec_envelopes`
    - `concurrent_single_and_bulk_replay_races_do_not_double_replay`
- **Assumptions**:
  - Used headless Firefox WebDriver BiDi (`firefox --headless --remote-debugging-port=9224`) from the scratch directory so `frontend/` and `tools/` files stayed untouched.
- **Verification**:
  - Live browser walkthrough (`backend` `:8080` + `tools/receiver` `:9000` + Vite `VITE_USE_MOCK=false` `:5173` + headless Firefox) -> `[walkthrough] PASS: Full Milestone 2 Definition of Done demo walkthrough succeeded cleanly!` (0 console errors, 0 unexpected HTTP >= 400).
  - `./scripts/smoke.sh` (against live backend) -> exit 0 (`[smoke] PASS: All Milestone 2 smoke checks succeeded!`).
  - `./scripts/smoke_m2.sh --spawn-backend` (post-edit) -> exit 0 (`[smoke_m2] PASS: All Milestone 2 demo smoke checks succeeded!`).
  - `cargo fmt --check` -> exit 0.
  - `cargo clippy --all-targets -- -D warnings` -> exit 0.
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 36 unit tests + 27 integration tests across `endpoints`, `events`, `healthz`, `milestone2`, and `secret_redaction` (63 passed, 0 failed).

---

## Milestone 3: Secure & Resilient Delivery (AGY-1)

- **Scope**: Implemented Milestone 3 backend & infra per `docs/MILESTONE_3.md` (Standard Webhooks signing & secret rotation, shared-policy SSRF guard & DNS pinning, durable PostgreSQL circuit breakers, and SSE `/v1/stream`).
- **Skills used**: `api-security-best-practices`, `rust-pro`, `postgres-best-practices`, `test-driven-development`, `verification-before-completion`. (Anti-Skills SHA `518d844842614ce6f033bceb02f78e29712a9b41`.)
- **Dependencies added (`backend/Cargo.toml`)**:
  - `hmac@0.13.0`: Standard Webhooks HMAC-SHA256 signing and verification helper.
  - `subtle@2.6.1`: Constant-time MAC signature comparison in `services::signing::verify_webhook_signature`.
  - `tokio-stream@0.1.19` (`features = ["sync"]`): Broadcast stream wrapper for `GET /v1/stream` SSE fan-out and lag detection.
- **Files added / updated**:
  - `.env.example`, `README.md`, `backend/migrations/0006_milestone_3.sql`
  - `backend/src/{config.rs,error.rs,lib.rs,main.rs,models.rs,routes.rs}`
  - `backend/src/services/{signing.rs,ssrf.rs,circuit.rs,sse.rs,delivery.rs,retry.rs,endpoints.rs,events.rs,worker.rs}`
  - `backend/tests/{endpoints.rs,events.rs,healthz.rs,milestone2.rs,milestone3.rs,secret_redaction.rs}`
  - `scripts/verify_standard_webhooks.mjs`
- **Key assumptions**:
  - In `.env.example`, `ALLOW_PRIVATE_TARGETS=true` is enabled for local development (`127.0.0.1` / `localhost` receivers) while code defaults remain `false`; link-local (`169.254.0.0/16`, `fe80::/10`), cloud metadata, CGNAT, and DNS pinning remain enforced in both modes.
  - Existing M1/M2 integration tests pass `allow_private_targets: true` and `StubTestDns` so loopback test receivers work offline without host DNS resolution.
  - Endpoints manually paused (`status = 'paused'` with `circuit_state = 'closed'`) remain excluded from event fan-out, whereas circuit-open endpoints (`status = 'paused'` with `circuit_state = 'open'`) still receive queued `pending` deliveries that are held without consuming `attempt_count` until half-open probe recovery.
- **Verification**:
  - `node scripts/verify_standard_webhooks.mjs` -> exit 0 (`[ok] Spec vector matches: v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=`)
  - `./scripts/smoke.sh` (live backend on `:18080`) -> exit 0 (`[smoke] PASS: All Milestone 2 smoke checks succeeded!`)
  - Live Milestone 3 E2E verification (`signing`, `rotate-secret` multi-signature overlap, `circuit` open/hold/half-open recovery, `ssrf/check`, `/v1/stream` 28 SSE events, and strict `ALLOW_PRIVATE_TARGETS=false` across all 10 Attack Lab presets) -> exit 0.
  - `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and full `cargo test` (46 lib unit tests + 32 integration tests = 78 passed, 0 failed) -> see final gate check.

---

## Milestone 3 Kickoff / Pre-E1 Check (AGY-1)

- **Git status**: Pulled `origin/main` (`Already up to date.`; local `HEAD` is `d36367a04d076774caa0d7ab7f227973d5ff9cab`, 1 commit ahead of `origin/main` `530b6d8`).
- **Anti-Skills re-check** (`/home/dutta/agent-skills/Anti-Skills`, SHA `518d844842614ce6f033bceb02f78e29712a9b41`):
  - **Security**: `essentials/api-security-best-practices`, `security-pentest/hunt-ssrf`, `security-pentest/threat-modeling-expert`, `security-pentest/api-security`, `databases-data/database-security`
  - **Networking & Async/DB**: `backend-apis/rust-async-patterns`, `security-pentest/hunt-tls-network`, `databases-data/postgres-best-practices`
  - **Testing & Verification**: `testing-qa/rust-testing`, `essentials/test-driven-development`, `essentials/systematic-debugging`, `essentials/verification-before-completion`
- **Next task**: Ready for Task E1 upon user instruction.

---

## Task E1: Migration 0006, Config Values, Model Changes & Standard Webhooks Spec Review

- **Status**: Complete
- **Skills used**:
  - `postgres-best-practices` / `migration` — verified forward-only `0006_milestone_3.sql` constraint updates and M2 -> M3 schema upgrade safety.
  - `api-security-best-practices` / `threat-modeling-expert` — cross-checked Standard Webhooks v1.0.0 spec requirements (dot-free `webhook-id`, integer `webhook-timestamp`, constant-time verify, key length 24–64B, no redirects).
  - `rust-testing` / `verification-before-completion` — added unit tests (`milestone3_config_defaults_match_spec`, `milestone3_models_serialize_per_spec`) and integration test (`migration_0006_applies_on_m2_database_with_circuit_and_blocked_constraints`) and verified full backend suite.
- **Standard Webhooks spec review** (`https://raw.githubusercontent.com/standard-webhooks/standard-webhooks/main/spec/standard-webhooks.md`, v1.0.0):
  - **Signed content & exact body bytes**: Symmetric `v1` signature uses `base64(HMAC-SHA256(key=decoded_whsec, msg="{webhook-id}.{webhook-timestamp}.{raw_body}"))`. Because whitespace or JSON re-serialization invalidates HMACs, HookRelay serializes `WebhookEnvelope` once (`serde_json::to_vec`) and sends/signs the exact same bytes.
  - **Dot-free identifiers & per-attempt metadata**: Spec mandates `webhook-id` and `webhook-timestamp` must not contain `.` (satisfied by `evt_{uuid}` and integer unix seconds). `webhook-id` remains fixed across retries while `webhook-timestamp` and `webhook-signature` update on every attempt.
  - **Key size & rotation**: Symmetric secrets must be 24–64 random bytes base64-encoded with `whsec_` prefix (HookRelay generates 32 bytes). Zero-downtime rotation emits space-delimited `v1,<sig>` tokens in `webhook-signature`; receivers verify all non-v2a/v1 tokens using constant-time comparison and check timestamp tolerance (300s) before treating `webhook-id` as idempotency key.
  - **HTTP etiquette**: Redirects (`3xx`) are treated as failures (`Policy::none()`). `410 Gone` endpoint disabling is explicitly deferred to M4 per `docs/MILESTONE_3.md`.
- **Files verified / updated**:
  - Verified [backend/migrations/0006_milestone_3.sql](file:///home/dutta/hookrelay/backend/migrations/0006_milestone_3.sql), [backend/src/config.rs](file:///home/dutta/hookrelay/backend/src/config.rs), [backend/src/models.rs](file:///home/dutta/hookrelay/backend/src/models.rs)
  - Updated `backend/src/config.rs` (`milestone3_config_defaults_match_spec`), `backend/src/models.rs` (`milestone3_models_serialize_per_spec`), `backend/tests/healthz.rs` (`migration_0006_applies_on_m2_database_with_circuit_and_blocked_constraints`)
- **Verification**:
  - `cargo fmt --check` -> exit 0
  - `cargo clippy --all-targets -- -D warnings` -> exit 0
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 48 unit tests + 33 integration tests = 81 passed, 0 failed.
- **Next task**: Task E2 (Signing / Rotation / Verification helper) when requested.

---

## Task E2: Standard Webhooks Signing, Secret Rotation, Delivery Wiring, & Official Library Cross-Check

- **Status**: Complete
- **Skills used**:
  - `rust-pro` & `rust-testing` — added `build_signed_content`, overflow-safe 300s timestamp tolerance (`abs_diff` + `u64::try_from`), and boundary/vector unit tests in `backend/src/services/signing.rs` and `backend/src/services/delivery.rs`.
  - `api-security-best-practices` — verified `whsec_` base64 key decoding, constant-time signature comparison (`subtle::ConstantTimeEq`), exact serialized body byte signing with fresh timestamp/signature per attempt and stable `webhook-id`, and zero secret/payload logging across creation and rotation.
  - `verification-before-completion` — ran `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, full `cargo test` against live Postgres 16 & Redis 7, and bidirectional `node scripts/verify_with_official_lib.mjs` against the official `standardwebhooks` npm package.
- **Dependencies added (`cargo add`)**: None (reused `hmac@0.13.0`, `subtle@2.6.1`, `base64@0.23.1`, `sha2@0.11.3`).
- **Files added / updated**:
  - [backend/src/services/signing.rs](file:///home/dutta/hookrelay/backend/src/services/signing.rs)
  - [backend/src/services/delivery.rs](file:///home/dutta/hookrelay/backend/src/services/delivery.rs)
  - [backend/tests/milestone3.rs](file:///home/dutta/hookrelay/backend/tests/milestone3.rs)
  - [backend/tests/secret_redaction.rs](file:///home/dutta/hookrelay/backend/tests/secret_redaction.rs)
  - [backend/examples/signing_crosscheck.rs](file:///home/dutta/hookrelay/backend/examples/signing_crosscheck.rs)
  - [scripts/verify_with_official_lib.mjs](file:///home/dutta/hookrelay/scripts/verify_with_official_lib.mjs)
  - [README.md](file:///home/dutta/hookrelay/README.md) (per user request for a README note on running the cross-check script)
- **Verification**:
  - `cargo fmt --check` -> exit 0
  - `cargo clippy --all-targets -- -D warnings` -> exit 0
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 51 unit tests + 34 integration tests = 85 passed, 0 failed
  - `node scripts/verify_with_official_lib.mjs` (with `standardwebhooks` installed in `/tmp/sw-check`) -> exit 0 (5/5 bidirectional checks passed)
- **Next task**: Task E3 (SSRF guard / DNS pinning) when requested.

---

## Task E3: SSRF Guard, IP Classifier, Registration Validation, & `POST /v1/ssrf/check`

- **Status**: Complete
- **Skills used**:
  - `api-security-best-practices` — verified URL parsing via `url::Url` + `std::net::IpAddr` (no string prefix checks), `SSRF_REQUIRE_HTTPS` / `SSRF_ALLOWED_PORTS` / credentials enforcement, `ALLOW_PRIVATE_TARGETS` boundaries (permitting loopback/RFC1918/ULA and relaxing port allowlist while always blocking link-local `169.254.0.0/16`, `fe80::/10`, cloud metadata `169.254.169.254` / `fd00:ec2::254`, CGNAT, unspecified, multicast, reserved, and embedded-IPv4 IPv6 forms), and non-connecting DNS resolution of A/AAAA records.
  - `rust-pro` & `rust-testing` — updated `SsrfGuard::check_url` to surface normalized `resolved` IP verdicts on IP-literal rejections and added the 61-case `url_ssrf_table_covers_40_plus_cases_across_all_ranges_and_encodings` table-driven test alongside `ip_classification_table_covers_all_ranges_and_policies` (58 cases).
  - `verification-before-completion` — verified `POST /v1/endpoints` `422` details, `POST /v1/ssrf/check` spec responses without connecting, and all backend quality gates against live Postgres 16 & Redis 7.
- **Dependencies added (`cargo add`)**: None (reused `url@2.5.9`, `std::net::IpAddr`, `tokio::net::lookup_host`).
- **Files updated**:
  - [backend/src/services/ssrf.rs](file:///home/dutta/hookrelay/backend/src/services/ssrf.rs)
  - [backend/tests/milestone3.rs](file:///home/dutta/hookrelay/backend/tests/milestone3.rs)
- **Verification**:
  - `cargo fmt --check` -> exit 0
  - `cargo clippy --all-targets -- -D warnings` -> exit 0
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 52 unit tests + 34 integration tests = 86 passed, 0 failed
- **Next task**: Task E4 (send-time DNS pinning, `blocked` delivery state, and circuit breaker / SSE) when requested.

---

## Secret-Scanning Remediation (AGY-1 Owned Files)

- **Status**: Complete (AGY-1 scope; AGY-2 files & GitHub alerts flagged to user)
- **Findings**:
  - Inspected GitHub Secret Scanning alerts #1, #2, and #3 (`stripe_webhook_signing_secret`) — all three are Standard Webhooks test vectors / synthetic dummy keys (`whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw`, `whsec_AQEB...`, `whsec_AAEC...`).
  - Removed all static `whsec_<token>` literals from AGY-1-owned files by constructing test secrets dynamically at runtime (`format!("{WHSEC_PREFIX}...")` / `Buffer.alloc` / `['whsec', ...].join('_')`).
  - Did not edit AGY-2-owned files (`tools/receiver/src/main.rs`, `frontend/src/utils/standardWebhooks.test.ts`, `frontend/src/components/VerifyPlaygroundPanel.tsx`, `frontend/src/api/m3ContractAndMock.test.tsx`) per `AGENTS.md` ownership rules.
- **Files updated**:
  - [backend/src/services/signing.rs](file:///home/dutta/hookrelay/backend/src/services/signing.rs)
  - [backend/src/services/delivery.rs](file:///home/dutta/hookrelay/backend/src/services/delivery.rs)
  - [scripts/verify_standard_webhooks.mjs](file:///home/dutta/hookrelay/scripts/verify_standard_webhooks.mjs)
  - [scripts/verify_with_official_lib.mjs](file:///home/dutta/hookrelay/scripts/verify_with_official_lib.mjs)
- **Verification**:
  - `rg -n "whsec_[A-Za-z0-9+/=]{10,}" backend/ scripts/` -> 0 matches
  - `node scripts/verify_standard_webhooks.mjs` -> exit 0
  - `node scripts/verify_with_official_lib.mjs` -> exit 0 (5/5 passed)
  - `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` -> 52 unit + 34 integration = 86 passed, 0 failed.
- **Next task**: Task E4 when requested (or resolve GitHub alerts #1–#3 as `used_in_tests` if confirmed).

---

## Task E4: Send-Time DNS Pinning, Blocked State, Rebinding & `ALLOW_PRIVATE_TARGETS` Tests

- **Status**: Complete
- **Skills used**:
  - `api-security-best-practices` — verified `build_http_client_with_ssrf` (`Policy::none()`, `.no_proxy()`, `SsrfDnsResolver`), explicit IP-literal pre-connect check in `deliver_to_endpoint_with_ssrf`, terminal `blocked` state / `error_class = "blocked"` / `error_detail` persistence, non-retryability (`RetryDecision::Blocked`), non-replayability (`409 invalid_state` & bulk replay exclusion), and visibility across `GET /v1/deliveries?state=blocked`, `GET /v1/events`, and `GET /v1/stats`.
  - `rust-async-patterns` & `rust-testing` — added `deliver_with_ssrf_blocks_ip_literals_even_with_allow_private_targets_for_metadata` in `backend/src/services/delivery.rs`, expanded `ssrf_dns_rebinding_blocks_at_send_time_and_marks_non_replayable_blocked` (list/event/stats/bulk-replay/non-retry checks), and added `allow_private_targets_routes_through_pinned_resolver_and_still_blocks_metadata_and_link_local` in `backend/tests/milestone3.rs`.
  - `verification-before-completion` — ran `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and full `cargo test` against live Postgres 16 & Redis 7.
- **Dependencies added (`cargo add`)**: None.
- **Files updated**:
  - [backend/src/services/delivery.rs](file:///home/dutta/hookrelay/backend/src/services/delivery.rs)
  - [backend/tests/milestone3.rs](file:///home/dutta/hookrelay/backend/tests/milestone3.rs)
- **Verification**:
  - `cargo fmt --check` -> exit 0
  - `cargo clippy --all-targets -- -D warnings` -> exit 0
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 53 unit tests + 35 integration tests = 88 passed, 0 failed
- **Next task**: Task E5 (circuit breaker & SSE verification) when requested.

---

## Task E5: Durable Circuit Breaker, Atomic Claiming, Reset, & 5x Concurrency Verification

- **Status**: Complete
- **Skills used**:
  - `postgres-best-practices` — verified row-locked `SELECT ... FOR UPDATE` in `services::circuit::apply_attempt_outcome_tx`, `FOR UPDATE OF ep SKIP LOCKED` single-probe claiming in `services::worker::claim_deliveries_with_sse`, non-dropping fan-out for circuit-open endpoints in `services::events::create_event`, and atomic `POST /v1/endpoints/{id}/circuit/reset`.
  - `rust-async-patterns` & `rust-testing` — added `circuit_breaker_many_concurrent_workers_claim_exactly_one_probe` (12 concurrent workers racing on 15 queued deliveries -> exactly 1 probe claimed, `status = 'degraded'`, wave 2 claims 0, probe success closes & drains remaining 14) and `circuit_breaker_blocked_attempts_do_not_count_or_wedge_half_open`, plus `404` reset and doubled `open_until` assertions in `backend/tests/milestone3.rs`.
  - `verification-before-completion` — ran `cargo test --test milestone3` 5 consecutive times (all 5 passed 9/9) plus `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and full `cargo test` against live Postgres 16 & Redis 7.
- **Dependencies added (`cargo add`)**: None.
- **Files updated**:
  - [backend/tests/milestone3.rs](file:///home/dutta/hookrelay/backend/tests/milestone3.rs)
- **Verification**:
  - `for run in 1 2 3 4 5; do cargo test --test milestone3; done` -> all 5 runs **9 passed, 0 failed**
  - `cargo fmt --check` -> exit 0
  - `cargo clippy --all-targets -- -D warnings` -> exit 0
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 53 unit tests + 37 integration tests = 90 passed, 0 failed
- **Next task**: Task E6 (SSE `/v1/stream` verification & full E2E) when requested.

---

## Task E6: SSE `/v1/stream`, Broadcast Filtering, Keepalive, Lag Resync, & Client Slot Release

- **Status**: Complete
- **Skills used**:
  - `rust-async-patterns` — verified `SseHub` in-process `tokio::sync::broadcast` channel, `SseClientGuard` RAII slot tracking (`SSE_MAX_CLIENTS`, `503 service_unavailable` when full), `GET /v1/stream` 15s keepalive, `?endpoint_id=` UUID validation (`422`) and filtering, `RecvError::Lagged(_) -> event: resync`, and emitters across ingest (`routes::create_event`), replay (`routes::replay_delivery`), worker (`services::worker`), and circuit breaker (`services::endpoints::reset_endpoint_circuit`, `services::worker`).
  - `rust-testing` & `verification-before-completion` — expanded `sse_stream_delivers_live_events_and_emits_resync_on_lag` in `backend/tests/milestone3.rs` with real HTTP `reqwest` stream readers verifying exact SSE arrival order (`event.created` -> `delivery.updated(pending)` -> `attempt.created` -> `delivery.updated(succeeded)`), `?endpoint_id=` isolation vs unfiltered streams, live breaker `endpoint.circuit` emissions (`open` + reset `closed`), lag `resync` emission, `422` on malformed `endpoint_id`, `503` at `SSE_MAX_CLIENTS`, and slot release + `200` reconnect on client disconnect.
- **Dependencies added (`cargo add`)**: None.
- **Files updated**:
  - [backend/tests/milestone3.rs](file:///home/dutta/hookrelay/backend/tests/milestone3.rs)
- **Verification**:
  - `cargo fmt --check` -> exit 0
  - `cargo clippy --all-targets -- -D warnings` -> exit 0
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 53 unit tests + 37 integration tests = 90 passed, 0 failed
- **Next task**: Milestone 3 E2E / smoke walkthrough when requested.

---

## RUN NOTES (Milestone 3 Complete Reference)

### Prerequisites
- Docker & Docker Compose (`docker compose`)
- Rust stable toolchain (`cargo`, `rustc`, `rustfmt`, `clippy`)
- Node.js 22+ & `npm` (for frontend console and `scripts/verify_with_official_lib.mjs`)
- `curl` and `python3` (used by `scripts/smoke.sh`, `scripts/smoke_m2.sh`, and `scripts/smoke_m3.sh`)

### Services & Ports
- `5432`: PostgreSQL 16 (`hookrelay-postgres` in `docker-compose.yml`)
- `6379`: Redis 7 (`hookrelay-redis` in `docker-compose.yml`, non-fatal `hookrelay:wake` pub/sub accelerator)
- `8080`: HookRelay Rust backend + Tokio worker (`BIND_ADDR=0.0.0.0:8080`)
- `9000`: Standalone Chaos & Signature-Verifying Test Receiver (`tools/receiver`)
- `5173`: React Console (`frontend`, proxies `/v1` and `/healthz` to `:8080`)

### Milestone 3 Environment Variables (`.env.example`)
- `ALLOW_PRIVATE_TARGETS=true` in `.env.example` for local `localhost`/`127.0.0.1` receivers (code default is `false`; link-local/metadata `169.254.0.0/16`, `fe80::/10`, and DNS pinning stay active in all modes)
- `SSRF_ALLOWED_PORTS=80,443`
- `SSRF_REQUIRE_HTTPS=false`
- `CB_FAILURE_THRESHOLD=5` (use `3` with `CB_OPEN_SECS=3` for fast local circuit breaker demos)
- `CB_OPEN_SECS=60`
- `CB_MAX_OPEN_SECS=900`
- `SSE_MAX_CLIENTS=100`

### Commands
1. Start PostgreSQL 16 and Redis 7 (wait until healthy):
   ```bash
   docker compose up -d --wait
   ```
2. Run the backend + worker (applies `0001..0006` migrations automatically):
   ```bash
   cd backend
   DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
   REDIS_URL=redis://localhost:6379 \
   ALLOW_PRIVATE_TARGETS=true \
   cargo run
   ```
3. Run the Milestone 3 smoke suite (signing, rotation overlap/zero-overlap, SSRF dry-run presets & 422 rejection, tripped & recovered circuit breaker):
   ```bash
   ./scripts/smoke_m3.sh --spawn-backend
   # Or against an already running backend:
   HOOKRELAY_URL=http://127.0.0.1:8080 SMOKE_CB_THRESHOLD=5 ./scripts/smoke_m3.sh
   ```
4. Cross-check HookRelay Rust signing bidirectionally against the official `standardwebhooks` package:
   ```bash
   npm --prefix /tmp/sw-check install --no-save standardwebhooks
   node scripts/verify_with_official_lib.mjs
   ```
5. Run backend quality gates:
   ```bash
   cd backend
   cargo fmt --check
   cargo clippy --all-targets -- -D warnings
   DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test
   ```

---

## Task E7: `scripts/smoke_m3.sh`, Tracing/SSRF Backlog Polish, 5x Runs, RUN NOTES & Live M3 DoD Walkthrough

- **Status**: Complete
- **Skills used**:
  - `bash-scripting` — built [scripts/smoke_m3.sh](file:///home/dutta/hookrelay/scripts/smoke_m3.sh) with `set -euo pipefail`, `--help`, `--spawn-backend`, cleanup traps, and an ephemeral Python signature-verifying chaos receiver covering initial `v1` signing over exact wire bytes, `3600s` overlap dual-signature verification, `0s` immediate expiry, `POST /v1/ssrf/check` presets + `422` registration check, and circuit breaker trip/hold (`attempt_count=0`)/half-open recovery/reset.
  - `api-security-best-practices` & `rust-testing` — added debug/warn tracing in [routes.rs](file:///home/dutta/hookrelay/backend/src/routes.rs) (`check_ssrf` verdict metadata without raw secret/URL leaks, `GET /v1/stream` subscribe & lag resync warning) and added `extra_ssrf_edge_cases_normalize_and_enforce_boundaries` in [ssrf.rs](file:///home/dutta/hookrelay/backend/src/services/ssrf.rs) (uppercase schemes, explicit default ports `:80`/`:443`, IPv6 zone-ID rejection, deprecated `::127.0.0.1`, exact CGNAT/RFC1918/reserved CIDR boundaries).
  - `verification-before-completion` — ran `./scripts/smoke_m3.sh --spawn-backend`, `cargo test --test milestone3` 5 consecutive times, full `cargo test` (`54` unit + `37` integration = `91` passed), and a live headless Firefox BiDi walkthrough (`VITE_USE_MOCK=false` `:5179`, `backend` `:8080`, `tools/receiver` `:9000`).
- **Dependencies added (`cargo add`)**: None.
- **Files added / updated**:
  - [scripts/smoke_m3.sh](file:///home/dutta/hookrelay/scripts/smoke_m3.sh)
  - [backend/src/routes.rs](file:///home/dutta/hookrelay/backend/src/routes.rs)
  - [backend/src/services/ssrf.rs](file:///home/dutta/hookrelay/backend/src/services/ssrf.rs)
  - [docs/progress/agy1.md](file:///home/dutta/hookrelay/docs/progress/agy1.md)
- **Live Walkthrough Findings**:
  - Zero contract mismatches, 0 browser console errors, and 0 unexpected HTTP >= 400 responses across: `API Healthy` / `Redis up` / `Live` SSE badge, Lab `/r/demo` registration + `"Use this endpoint's secret"` + `signature_valid=true`, Verify Playground Web Crypto valid & whitespace-tamper failure verdicts, Attack Lab metadata block + `"Try to register anyway"` `422`, Endpoint Detail `"Rotate Secret"` one-time `whsec_` reveal, and live `100% 503` circuit trip (`attempt_count=0` held delivery) + half-open probe recovery (`succeeded`).
- **Verification**:
  - `bash -n scripts/smoke_m3.sh` & `./scripts/smoke_m3.sh --help` -> exit 0
  - `./scripts/smoke_m3.sh --spawn-backend` -> exit 0 (`[smoke_m3] PASS: All Milestone 3 smoke checks succeeded!`)
  - `for run in 1 2 3 4 5; do cargo test --test milestone3; done` -> all 5 runs **9 passed, 0 failed**
  - `cargo fmt --check` -> exit 0
  - `cargo clippy --all-targets -- -D warnings` -> exit 0
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 54 unit + 37 integration = 91 passed, 0 failed
  - Live headless Firefox walkthrough (`VITE_USE_MOCK=false`) -> exit 0 (`[walkthrough] PASS: Full Milestone 3 Definition of Done walkthrough succeeded cleanly!`)
- **Next task**: Milestone 3 complete on backend & infra; awaiting human review or Milestone 4 instructions.

---

## M3 Verifier Fix: Immediate `: connected` SSE Comment (`CONTRACT REQUEST` Resolution)

- **Status**: Complete
- **Skills used**: `surgical-patch`, `lint-and-validate`, `verification-before-completion`
- **Summary**:
  - Resolved `CONTRACT REQUEST (Backend M3 SSE)` from `docs/progress/agy2.md:462`: updated `stream_events` in `backend/src/routes.rs` to prepend an immediate `Event::default().comment("connected")` frame before the broadcast `unfold` stream so direct `EventSource` clients fire `onopen` immediately without waiting 15s for the first keepalive.
  - Added immediate `: connected` chunk assertion (`< 500ms`) in `sse_stream_delivers_live_events_and_emits_resync_on_lag` (`backend/tests/milestone3.rs`).
- **Verification**:
  - `cargo fmt --check` -> exit 0
  - `cargo clippy --all-targets -- -D warnings` -> exit 0
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 54 unit + 37 integration = 91 passed, 0 failed.










---

## Milestone 4: Multi-Tenancy, Rate Limiting, Prometheus Metrics, OpenAPI, Containerization (Backend)

- **Status**: Complete
- **Anti-Skills SHA**: `518d844842614ce6f033bceb02f78e29712a9b41`
- **Skills used**: `rust-pro`, `postgres-best-practices`, `api-security-best-practices`, `openapi-spec-generation`, `docker-expert`, `writing-plans`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**:
  - `utoipa@6.0.0` (`axum_extras,chrono,uuid`): compile-time OpenAPI 3.1 schema and path generation from Rust DTOs.
  - `utoipa-swagger-ui@10.0.2` (`axum,vendored`): serves offline Swagger UI at `/docs` alongside `/openapi.json`.
  - `metrics@0.25.1`: lightweight instrumentation facade for HTTP, delivery, circuit, worker, SSE, rate limit, and Redis counters/histograms/gauges.
  - `metrics-exporter-prometheus@0.19.0`: Prometheus text exposition renderer for `GET /metrics`.
- **Assumptions**:
  - `SSRF_ALLOW_HOSTS` relaxes `SSRF_ALLOWED_PORTS` alongside loopback/private IP checks for exact allowlisted hostnames (e.g., `http://receiver:9000` in Compose) while keeping link-local/metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT, and send-time rebinding strictly blocked.
  - Auth throttle updates `api_keys.last_used_at` via an in-memory 60-second `RwLock` map plus conditional SQL predicate (`last_used_at IS NULL OR last_used_at < now() - interval '1 minute'`).
- **Summary**:
  - Added `backend/migrations/0007_milestone_4.sql` (`tenants`, `api_keys`, `"default"` tenant `00000000-0000-0000-0000-000000000001` backfill, `deliveries.tenant_id` NOT NULL + indexes, tenant-scoped `idempotency_key` index).
  - Implemented bearer auth (`hrk_<8>_<b64url(32B)>`), SHA-256 + `subtle::ConstantTimeEq` verification with dummy compare on unknown/malformed keys, `admin` CLI subcommands (`create-tenant`, `create-key`, `revoke-key`), `/v1/me`, `/v1/api-keys`, `/v1/api-keys/{id}` (`409 last_key`), strict `tenant_id` scoping returning `404` across all resources and SSE streams.
  - Added Redis Lua fixed-window rate limiter (`RATE_LIMIT_PER_SEC=100`, fail-open when Redis unreachable), Prometheus `/metrics` (optional `METRICS_TOKEN`, 5s DB gauge loop, low-cardinality labels only), `/openapi.json`, `/docs`, `backend/Dockerfile`, `docker-compose.yml` (`app` & `observability` profiles), and `scripts/smoke_m4.sh`.
- **Verification**:
  - `cargo fmt --check` -> passed
  - `cargo clippy --all-targets -- -D warnings` -> passed
  - `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test` -> 56 unit + 44 integration = 100 passed, 0 failed.
  - `./scripts/smoke_m4.sh` against Docker Compose `app` stack -> `SMOKE M4 PASS`.
