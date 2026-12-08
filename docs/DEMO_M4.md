# HookRelay Milestone 4 Demo: Multi-Tenancy, Operability & Full Container Stack

This walkthrough demonstrates the full Milestone 4 stack running in Docker Compose:

- **PostgreSQL 16** + **Redis 7**
- **HookRelay backend + worker** (`http://localhost:8080`, `ALLOW_PRIVATE_TARGETS=false`, `SSRF_ALLOW_HOSTS=receiver`)
- **HookRelay Console UI** (`http://localhost:3000`, nginx reverse proxy + CSP + `fetch()` SSE)
- **HookRelay Test Receiver** (`http://localhost:9000`)
- Optional **Prometheus** (`http://localhost:9090`) and **Grafana** (`http://localhost:3001`)

---

## 1. Start the full application stack

```bash
docker compose --profile app up -d --build --wait
```

Verify health:

```bash
curl -sf http://localhost:8080/healthz
```

## 2. Bootstrap two isolated tenants via the `admin` CLI

There is no unauthenticated admin HTTP surface. Provision tenants and keys directly via the backend CLI:

```bash
docker compose exec backend /app/hookrelay admin create-tenant --name acme
docker compose exec backend /app/hookrelay admin create-tenant --name beta
```

Save each printed `api_key=hrk_...` value (shown once).

Additional CLI commands:

```bash
docker compose exec backend /app/hookrelay admin create-key --tenant acme --name ci-deploy
docker compose exec backend /app/hookrelay admin revoke-key --prefix <8-char-prefix>
```

## 3. Authenticate and verify tenant isolation

```bash
ACME_KEY="hrk_..."
BETA_KEY="hrk_..."

# Unauthenticated /v1 requests return 401 + WWW-Authenticate: Bearer
curl -i http://localhost:8080/v1/me

# Authenticated caller identity + RateLimit headers
curl -i -H "Authorization: Bearer ${ACME_KEY}" http://localhost:8080/v1/me

# Register an endpoint targeting the compose test receiver (allowlisted via SSRF_ALLOW_HOSTS=receiver)
EP_JSON=$(curl -sf -X POST -H "Authorization: Bearer ${ACME_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"url":"http://receiver:9000/r/acme-demo","event_types":["order.created"]}' \
  http://localhost:8080/v1/endpoints)
EP_ID=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"${EP_JSON}")
EP_SECRET=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])' <<<"${EP_JSON}")

# Beta tenant cannot inspect or mutate Acme's endpoint (returns 404, never 403)
curl -i -H "Authorization: Bearer ${BETA_KEY}" "http://localhost:8080/v1/endpoints/${EP_ID}"
```

## 4. Open the Console, Swagger UI, and Observability

1. Open `http://localhost:3000` in your browser.
2. Sign in with `ACME_KEY` (`sessionStorage` only; SSE uses `fetch()` with `Authorization: Bearer`).
3. Configure the test receiver secret or inspect live deliveries in real time.
4. Open **API Keys** in the left navigation to create or revoke keys (revoking the last active key returns `409 last_key`).
5. Click **Docs** in the header (or visit `http://localhost:8080/docs/`) to browse the live OpenAPI 3.1 spec (`/openapi.json`).

Start Prometheus and Grafana if desired:

```bash
docker compose --profile app --profile observability up -d --wait
```

- Prometheus: `http://localhost:9090` (scrapes `backend:8080/metrics`)
- Grafana: `http://localhost:3001` (pre-provisioned **HookRelay Operations** dashboard)

## 5. Run the automated M4 smoke script

```bash
./scripts/smoke_m4.sh
```
