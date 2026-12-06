# HookRelay Milestone 3: Secure & Resilient Delivery Demo (`docs/DEMO_M3.md`)

A live end-to-end walkthrough demonstrating Standard Webhooks signing & zero-downtime secret rotation, durable PostgreSQL circuit breakers with live SSE updates, the SSRF Attack Lab, and DNS rebinding protection.

---

## Pre-Flight Setup (`VITE_USE_MOCK=false`)

Open 4 terminals in the repository root.

### Terminal 1 — Start PostgreSQL 16 & Redis 7

```bash
docker compose up -d --wait
docker compose ps
```

Confirm both `hookrelay-postgres` (`:5432`) and `hookrelay-redis` (`:6379`) report `Healthy`.

### Terminal 2 — Start the Rust Backend + Worker (`:8080`)

Use fast local timings so circuit breaker open/half-open transitions complete in ~10 seconds during the walkthrough:

```bash
cd backend
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
REDIS_URL=redis://localhost:6379 \
ALLOW_PRIVATE_TARGETS=true \
CB_FAILURE_THRESHOLD=5 \
CB_OPEN_SECS=10 \
CB_MAX_OPEN_SECS=60 \
RETRY_SCHEDULE_SECS=1,1,1,1,1,1,1 \
cargo run
```

> **Note on `ALLOW_PRIVATE_TARGETS`**:
> - Set `ALLOW_PRIVATE_TARGETS=true` when delivering to local `http://127.0.0.1:9000/r/demo` or `http://localhost:9000/r/demo`. Link-local (`169.254.0.0/16`, `fe80::/10`), cloud metadata (`169.254.169.254`, `fd00:ec2::254`), CGNAT (`100.64.0.0/10`), `user:pass@`, and DNS pinning remain strictly enforced.
> - Set `ALLOW_PRIVATE_TARGETS=false` (the production/code default) if you want the Attack Lab to block **all 10 presets** including `localhost`, `127.0.0.1`, `[::1]`, `10.0.0.1`, and `port 22`.

### Terminal 3 — Start the Signature-Verifying Test Receiver (`:9000`)

```bash
cd tools/receiver
cargo run
```

### Terminal 4 — Start the React Console against the Live Backend (`:5173`)

```bash
cd frontend
VITE_USE_MOCK=false npm run dev
```

Open **`http://localhost:5173`**. Confirm **`API Healthy`**, **`Redis up`**, and the green **`Live`** EventSource indicator in the header.

---

## Part 1 — Signing, Verification & Secret Rotation

1. **Register a signed Lab receiver**:
   - Open **Lab** in the left navigation (`demo` receiver -> `http://localhost:9000/r/demo`).
   - Click **Create endpoint for this receiver**.
   - Copy or inspect the one-time `whsec_...` secret card, then click **Use this endpoint's secret** in the **Runtime Chaos Config** card (`signing_secret` updates and syncs to `tools/receiver`).
   - Toggle **Reject invalid signatures with HTTP 401 (`reject_invalid`)** **on**.
2. **Send a signed event**:
   - Open **Send Event**, send `order.created`, and switch back to **Lab**.
   - In the **Live Received Requests** table, verify:
     - **Status**: `HTTP 200`
     - **`signature_valid` column**: `true (valid)`
     - Expand **Headers** to inspect `webhook-id` (`evt_...`), `webhook-timestamp`, and `webhook-signature` (`v1,<base64>`).
3. **Zero-downtime secret rotation (dual signatures during overlap)**:
   - Open **Endpoints** -> select `http://localhost:9000/r/demo`.
   - Click **Rotate Secret** to open the accessible **Rotate signing secret** dialog.
   - Enter an overlap window (e.g. `3600` seconds) and submit; save/copy the **new** `whsec_...` secret shown once.
   - Send another `order.created` event.
   - In **Lab → Live Received Requests**, expand **Headers** on the new entry:
     - `webhook-signature` now contains **two space-separated `v1,<sig>` tokens** (one for the previous secret still inside its overlap window, and one for the newly rotated secret).
     - Notice **`signature_valid`** stays `true (valid)` even though `tools/receiver` still holds the old secret — and if you update `tools/receiver`'s `signing_secret` to the **new** secret, deliveries signed during the overlap window verify against the new secret too!
4. **Verify Playground & SDK Snippets**:
   - In **Endpoint Detail**, switch between the **Node.js**, **Python**, and **Go** tabs (`ArrowLeft`/`ArrowRight` works via keyboard) and copy the `standardwebhooks` verification snippet.
   - Open **Verify Playground**, paste the `whsec_...` secret, `webhook-id`, `webhook-timestamp`, `webhook-signature` (single or multi-signature), and exact raw JSON body from **Lab**, or click **Load example** and test all five failure diagnostics:
     - **Mutate whitespace (format JSON)** → `body altered (whitespace/encoding)`
     - **Expire timestamp (-10m)** → `timestamp outside tolerance` (outside ±300s)
     - **Test wrong secret** → `wrong secret`
     - **Test bad secret encoding** → `bad secret encoding`
     - **Test malformed header** → `malformed header`
   - Also cross-check against the official `standardwebhooks` library from the terminal:
     ```bash
     npm --prefix /tmp/sw-check install --no-save standardwebhooks
     node scripts/verify_with_official_lib.mjs
     ```

---

## Part 2 — Circuit Breaker Trip, Held Deliveries & Recovery

1. **Trip the circuit breaker**:
   - In **Lab** (`demo`), click **Always fail (100% 503)** (`failure_rate = 1.0`, `fail_status = 503`).
   - Send `order.created` events until `CB_FAILURE_THRESHOLD` (`5`) consecutive failed attempts occur.
   - Observe live via `GET /v1/stream` (`endpoint.circuit` SSE event):
     - A warning toast appears: **`Circuit breaker opened`**.
     - The endpoint's status changes to **`paused`** and its circuit badge shows **`open · in 10s`** (counting down live every second).
2. **Verify held deliveries are not dropped and do not consume attempts**:
   - While the circuit is `open`, send another `order.created` event.
   - In **Deliveries** (and the delivery's **Timeline** drawer):
     - The delivery stays `pending` with **`0/8` attempts** and displays **`held: circuit open until <time> (<countdown>)`**.
     - `tools/receiver` receives **zero** requests while the circuit is `open`.
3. **Half-open probe recovery (and manual Reset)**:
   - In **Lab**, click **Healthy (0%)** before `open_until` expires.
   - Once the countdown reaches `due now`, the worker atomically claims **one** half-open probe (`status = degraded`, `circuit = half_open`).
   - The probe succeeds (`HTTP 200`), emitting a **`Circuit breaker closed`** success toast, restoring the endpoint to **`active`** (`closed`), and draining the held delivery to **`succeeded`**.
   - *(Optional)* Trip the circuit again (`Always fail`) and click **Reset Circuit** in **Endpoint Detail** to force immediate `closed`/`active` recovery without waiting for `open_until`.

---

## Part 3 — Attack Lab Walkthrough

1. Open **Attack Lab** in the left navigation.
2. Check the effective policy pill in the top-right (`allow_private_targets: false` under strict production defaults, or `allow_private_targets: true` in local dev).
3. Click through the 10 one-click attack presets:
   - `localhost`, `127.0.0.1`, `169.254.169.254`, `http://2130706433`, `[::1]`, `[::ffff:127.0.0.1]`, `10.0.0.1`, `100.64.0.1`, `user:pass@host`, `port 22`.
   - Observe the high-contrast **`BLOCKED`** verdict banner, normalized host/IP, per-IP category (`loopback`, `cloud_metadata`, `ipv6_embedded_v4`, `private`, `cgnat`, `credentials`, `bad_port`), and plain-language explanation.
   - Compare with **Public HTTPS example** (`https://hooks.example.com/webhook`), which shows **`ALLOWED`** (`public`).
4. Select `169.254.169.254` (always blocked regardless of `ALLOW_PRIVATE_TARGETS`) and click **Try to register anyway**:
   - Observe the **`REJECTED`** card showing `POST /v1/endpoints → HTTP 422 (validation_error)` and the `url: ...` field detail.

---

## Part 4 — Why DNS Rebinding Fails at Send Time

A classic SSRF bypass passes registration by pointing a hostname (e.g., `rebind.attacker.example`) at a public IP during `POST /v1/endpoints`, then lowers its DNS TTL so a second DNS lookup right before `reqwest` connects returns `127.0.0.1` or `169.254.169.254`.

HookRelay prevents this with **single-resolve DNS pinning** (`backend/src/services/ssrf.rs`):

1. **No check-then-fetch gap**: Every outbound `reqwest::Client` disables redirects (`Policy::none()`), disables proxies (`.no_proxy()`), and installs a custom `SsrfDnsResolver` (`reqwest::dns::Resolve`).
2. **Resolve once, filter, and pin**: At delivery time, `SsrfDnsResolver` resolves A/AAAA records once, classifies every returned IP against the SSRF policy (never permitting link-local or cloud metadata even when `ALLOW_PRIVATE_TARGETS=true`), and hands **only validated IPs** directly to the TCP connector. IP literals are checked explicitly before connecting because `reqwest` bypasses `Resolve` for literals.
3. **Terminal `blocked` outcome**: If DNS rebinds to a forbidden IP at send time, the delivery immediately settles in terminal state **`blocked`** (`not retried`), records `error_detail` explaining the blocked IP and category, returns **`409 invalid_state`** if replay is attempted, and **does not increment `consecutive_failures`** on the endpoint's circuit breaker (so an attacker cannot trip another tenant's/endpoint's circuit via SSRF).

In the console (**Deliveries** table and **Delivery Timeline**), `blocked` deliveries show **`blocked`** + **`not retried`** + the exact `error_detail`.

---

## Automated End-to-End Smoke Verification

Run the automated Milestone 3 smoke suite against Postgres, Redis, and an ephemeral or running backend:

```bash
./scripts/smoke_m3.sh --spawn-backend
```

## Clean Up

```bash
docker compose down -v
```
