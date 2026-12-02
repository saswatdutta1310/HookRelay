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
