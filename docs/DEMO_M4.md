# HookRelay Milestone 4 Demo Script

This script walks through the complete Milestone 4 feature set on the containerized Compose stack: multi-tenancy, strict `404` isolation, bearer auth & API key lifecycle, rate limiting, Standard Webhooks signing over `SSRF_ALLOW_HOSTS=receiver`, live `fetch()` SSE updates, OpenAPI `/docs/`, and Prometheus + Grafana observability.

---

## 1. Start the Full Stack (`--profile app --profile observability`)

```bash
docker compose --profile app --profile observability up -d --build --wait
```

Confirm all services are healthy:

```bash
curl -sf http://localhost:8080/healthz
# -> {"status":"ok","redis":"up"}
```

URLs open for the demo:
- **Console UI**: `http://localhost:3000`
- **Swagger UI / OpenAPI**: `http://localhost:8080/docs/` (or `http://localhost:3000/docs/`)
- **Prometheus**: `http://localhost:9090`
- **Grafana**: `http://localhost:3001` (Dashboard: **HookRelay Operations**)
- **Test Receiver**: `http://localhost:9000`

---

## 2. Bootstrap Two Isolated Tenants (`acme` & `beta`)

There is no unauthenticated admin HTTP API. Provision two tenants via the backend CLI (save both printed `api_key=hrk_...` values):

```bash
ACME_KEY=$(docker compose --profile app exec -T backend /app/hookrelay admin create-tenant --name acme | awk -F= '/^api_key=/{print $2}')
BETA_KEY=$(docker compose --profile app exec -T backend /app/hookrelay admin create-tenant --name beta | awk -F= '/^api_key=/{print $2}')
echo "ACME_KEY=${ACME_KEY}"
echo "BETA_KEY=${BETA_KEY}"
```

Optional CLI key management check:

```bash
docker compose --profile app exec -T backend /app/hookrelay admin create-key --tenant acme --name cli-ops
```

---

## 3. Prove Authentication & Cross-Tenant Isolation (`401` and `404`)

1. Unauthenticated `/v1/*` requests return `401 unauthorized` with `WWW-Authenticate: Bearer`:
   ```bash
   curl -i http://localhost:8080/v1/me
   ```
2. Authenticated `/v1/me` returns tenant identity and `RateLimit-Limit` / `RateLimit-Remaining` headers:
   ```bash
   curl -i -H "Authorization: Bearer ${ACME_KEY}" http://localhost:8080/v1/me
   ```
3. Register an endpoint as `acme` targeting the Compose `receiver` service (`SSRF_ALLOW_HOSTS=receiver` permits `receiver:9000`, while metadata `169.254.169.254` remains blocked):
   ```bash
   EP_JSON=$(curl -sf -X POST -H "Authorization: Bearer ${ACME_KEY}" \
     -H "Content-Type: application/json" \
     -d '{"url":"http://receiver:9000/r/acme-demo","event_types":["order.created"]}' \
     http://localhost:8080/v1/endpoints)
   EP_ID=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"${EP_JSON}")
   EP_SECRET=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])' <<<"${EP_JSON}")
   ```
4. Configure the receiver to verify `acme`'s signing secret:
   ```bash
   curl -sf -X PUT -H "Content-Type: application/json" \
     -d "{\"signing_secret\":\"${EP_SECRET}\",\"failure_rate\":0}" \
     http://localhost:9000/r/acme-demo/config
   ```
5. Query `acme`'s endpoint using **`BETA_KEY`** — HookRelay returns **`404 not_found`** (never `403`, preventing resource ID enumeration across tenants):
   ```bash
   curl -i -H "Authorization: Bearer ${BETA_KEY}" "http://localhost:8080/v1/endpoints/${EP_ID}"
   curl -i -X POST -H "Authorization: Bearer ${BETA_KEY}" "http://localhost:8080/v1/endpoints/${EP_ID}/rotate-secret" -d '{}'
   ```

---

## 4. Browser Console Walkthrough (`http://localhost:3000`)

1. **Login & `sessionStorage`**:
   - Open `http://localhost:3000`.
   - Submit an invalid key (`hrk_bad_key`) -> verify the inline `401` error banner.
   - Sign in with `ACME_KEY` -> header shows `Tenant: acme`, `API Healthy`, `Redis up`, `LIVE`, and `Live` (`fetch()` SSE connected with `Authorization: Bearer`).
   - Open DevTools -> Application -> verify the key is in `sessionStorage` (`hookrelay.api_key`) and **not** in `localStorage`.
2. **Signed Delivery & Live SSE**:
   - Open **Events** -> click **Send Event** -> click **Send twice** with event type `order.created`.
   - Confirm `#1 HTTP 202` and `#2 HTTP 200` (`Duplicate request: original returned`), and watch the delivery transition to `succeeded` in real time.
   - Click the delivery row to inspect the **Delivery Timeline Waterfall**, then open **Lab** (`acme-demo`) to confirm `signature_valid=true`.
3. **API Keys Lifecycle & `409 last_key`**:
   - Open **API Keys** -> inspect `Prefix`, `Created`, `Last Used`, and `Revoked` columns.
   - Create a second key (`ci-deploy`) -> verify the one-time plaintext key card + **Copy** button -> dismiss it.
   - Click **Revoke** on `ci-deploy` -> confirm in the modal dialog -> verify the `revoked` badge and timestamp.
   - Click **Revoke** on the remaining active key -> confirm -> observe the plain-language `409 last_key` explanation (`"Cannot revoke your last active API key..."`).
4. **Swagger UI (`/docs`)**:
   - Click **Docs** in the header to open Swagger UI (`/docs/`) backed by `/openapi.json`.
5. **Tenant Isolation in the UI**:
   - Click **Logout** in the header and sign in with `BETA_KEY`.
   - Confirm the header updates to `Tenant: beta` and **Endpoints**, **Events**, and **Deliveries** show clean empty states with zero visibility into `acme`'s data.

---

## 5. Observability (`:9090` & `:3001`)

1. Open **Prometheus** (`http://localhost:9090/targets`) and verify `hookrelay` (`backend:8080/metrics`) is `UP`.
2. Open **Grafana** (`http://localhost:3001`) -> Dashboards -> **HookRelay** -> **HookRelay Operations**.
3. Observe live panels for HTTP request rate & p95 latency, delivery states, attempt outcomes & p95 latency, oldest pending age, open circuits, worker in-flight count, SSE clients, and rate-limited count.

---

## 6. Automated Smoke Verification & Cleanup

Run the automated Milestone 4 end-to-end smoke check:

```bash
./scripts/smoke_m4.sh
# -> SMOKE M4 PASS
```

Tear down when finished:

```bash
docker compose --profile app --profile observability down -v
```
