# HookRelay Milestone 2: Definition of Done Demo Script

A step-by-step script ready for screen recording, demonstrating reliable asynchronous webhook delivery, `Idempotency-Key` deduplication, jittered retries, the Chaos Receiver Lab, dead-letter recovery, and end-to-end verification.

---

## Pre-Flight Setup (Before Recording)

Open 4 terminals (or split panes) in the repository root.

### Terminal 1 — Start PostgreSQL 16 & Redis 7

```bash
docker compose up -d --wait
docker compose ps
```

Verify both `hookrelay-postgres` and `hookrelay-redis` report `Healthy`.

### Terminal 2 — Start the Rust Backend + Worker (`:8080`)

For normal defaults (`RETRY_SCHEDULE_SECS=10,60,300,...`), run:

```bash
cd backend
DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
REDIS_URL=redis://localhost:6379 \
cargo run
```

> **Tip for a fast screen recording (~30 seconds to exhaust 8 attempts into `dead`):**
> Override `RETRY_SCHEDULE_SECS` with short bounds so you can film the entire retry chain live without cutting:
>
> ```bash
> cd backend
> DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay \
> REDIS_URL=redis://localhost:6379 \
> RETRY_SCHEDULE_SECS=2,3,4,5,6,8,10 \
> cargo run
> ```

### Terminal 3 — Start the Chaos Test Receiver (`:9000`)

```bash
cd tools/receiver
cargo run
```

Keep this terminal visible if you want to show live outbound webhook logs (`[r/demo] POST /r/demo -> 503 / 200`) alongside the browser.

### Terminal 4 — Start the React Console (`:5173`) against the Live Backend

```bash
cd frontend
VITE_USE_MOCK=false npm run dev
```

Open **`http://localhost:5173`** in your browser.

---

## Recording Script

### Scene 1 — Health, Redis Wake-Up & Queue Stats (~15s)

1. Point to the top-left status strip: **`API Healthy`**, **`Redis up`**, and **`LIVE`** badge.
2. Point to the **Stats Bar** across the top of the main view showing live counts from `GET /v1/stats`: **Pending**, **Delivering**, **Retrying**, **Succeeded**, **Dead**, and **Oldest pending**.

> **Talking point:** *"HookRelay runs on PostgreSQL as the queue and source of truth, with Redis accelerating wake-ups. Everything in this console is talking to the live Rust backend."*

---

### Scene 2 — Chaos Receiver Lab & Endpoint Registration (~25s)

1. Click **Lab** in the left navigation.
2. Confirm the receiver name is **`demo`** (`http://localhost:9000/r/demo`) and the status pill reads **`Synced`**.
3. Click **Create endpoint for this receiver**:
   - Point out the toast confirming registration (`http://localhost:9000/r/demo`) and the **one-time signing secret** card (`whsec_...`), then dismiss the secret card.
4. Set the **Chaos Config** sliders to force failures:
   - Slide **`failure_rate`** to **`100% (1.00)`** (or click **Always fail (100% 503)**).
   - Select **`503 Service Unavailable`** in **`fail_status`**.
   - Confirm **`Synced`** updates.

> **Talking point:** *"Instead of hardcoding flaky URLs, our Lab controls `/r/demo` at runtime over CORS. We just registered it and told it to fail 100% of requests with HTTP 503."*

---

### Scene 3 — Idempotency-Key, "Send twice" & 409 Conflict (~35s)

1. Click **Send Event** in the left navigation (or inside Lab) to open the Event Composer.
2. Click **Send twice** (with `order.created` and the sample payload):
   - Show the **Idempotency-Key** auto-populated (`idem_...`).
   - Point out the summary: `#1 HTTP 202 · #2 HTTP 200`.
   - Point out the prominent **`Duplicate request: original returned`** badge and **`Idempotent-Replayed: true`** header indicator.
   - Show that the delivery card starts as **`pending`** and begins updating live.
3. Demonstrate conflict protection:
   - Edit `"order_id"` in the JSON payload (e.g., `"ord_9105"`) while keeping the **same** `Idempotency-Key`.
   - Click **Send Event**.
   - Point out the plain-language **HTTP 409 Conflict** banner explaining why HookRelay blocked the mismatched payload, then click **Generate new key** (or close the drawer).

> **Talking point:** *"Producers get `202 Accepted` immediately. Repeating the exact request with the same `Idempotency-Key` returns the original event with `Idempotent-Replayed: true`, while reusing the key with different data returns a clear HTTP 409 conflict."*

---

### Scene 4 — Live Countdowns, Delivery Timeline Waterfall & Receiver Log (~40s)

1. Switch to **Deliveries** in the left navigation:
   - Show the **`Live 2s`** auto-polling badge and the **`retrying`** row counting down live (`retry in 3s`, `2s`, `1s`, `due now`).
   - Point out the **Stats Bar** updating live as attempts run.
2. Click the retrying delivery row to open the **Delivery Detail** drawer:
   - Scroll to the **Timeline** waterfall:
     - Show proportional colored attempt bars (`Server error (5xx)` / `HTTP 503`).
     - Point out the labelled **`Backoff gap: ...`** between attempts.
     - Point out the dashed **`next attempt in ...`** marker ticking down live.
   - Toggle **Text list** briefly to show the keyboard/screen-reader accessible timeline alternative, then toggle back to **Waterfall**.
3. Switch briefly to **Lab** to show the **Live Received Requests** log filling up with `HTTP 503` entries showing `attempt #1`, `attempt #2`, `webhook-id`, and the JSON payload.

> **Talking point:** *"Every attempt, its duration, HTTP status, jittered backoff gap, and live countdown to the next retry are visible both in the waterfall timeline and in the receiver's live log."*

---

### Scene 5 — Dead Letters & Recovery Replay (~35s)

1. Once all 8 attempts exhaust, open the delivery in the drawer and point out the **`dead: attempts exhausted`** end state.
2. Click **Dead letters** in the left navigation (`state=dead`), and select **`localhost:9000/r/demo`** in the **Endpoint** filter (or left sidebar).
3. Switch to **Lab** and click **Healthy (0%)** (`failure_rate = 0.0`) so `/r/demo` now returns `200 OK`.
4. Return to **Dead letters**:
   - Click **Replay all dead** (or per-row **Replay**).
   - Point out the confirmation dialog showing the exact count and target endpoint (`localhost:9000/r/demo`), then confirm.
   - Show the success toast (`Replayed N dead delivery...`).
   - Watch the delivery move through `pending` → `succeeded` (`HTTP 200`), and verify the **`HTTP 200`** entry in **Lab → Live Received Requests**.

> **Talking point:** *"Once the downstream service recovers, operators can inspect exhausted dead-letter deliveries and safely replay one or all dead deliveries for an endpoint without losing attempt history."*

---

### Scene 6 — Automated End-to-End Smoke Verification (~15s)

In a terminal, run the automated smoke test against the live backend:

```bash
./scripts/smoke.sh
```

Wait for:

```text
[smoke] PASS: All Milestone 2 smoke checks succeeded!
```

---

## Optional: Clean Up After Demo

```bash
docker compose down -v
```
