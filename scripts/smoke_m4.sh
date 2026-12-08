#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${HOOKRELAY_URL:-http://localhost:8080}"
FRONTEND_URL="${HOOKRELAY_FRONTEND_URL:-http://localhost:3000}"
RECEIVER_URL="${HOOKRELAY_RECEIVER_URL:-http://localhost:9000}"
DELIVERY_TARGET_URL="${HOOKRELAY_DELIVERY_TARGET_URL:-http://receiver:9000}"
COMPOSE_PROJECT_DIR="${COMPOSE_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

echo "==> 1. Waiting for HookRelay backend /healthz at ${BASE_URL}/healthz"
for _ in $(seq 1 30); do
  if curl -sf "${BASE_URL}/healthz" >/dev/null; then
    break
  fi
  sleep 1
done
curl -sf "${BASE_URL}/healthz" | grep -q '"status":"ok"'

echo "==> 2. Checking public OpenAPI, Docs, Frontend, and /metrics"
curl -sf "${BASE_URL}/openapi.json" | grep -q '"openapi":"3.1.'
curl -sf "${BASE_URL}/docs/" >/dev/null
curl -sf "${FRONTEND_URL}/" >/dev/null
curl -sf "${BASE_URL}/metrics" | grep -q 'hookrelay_http_requests_total'

echo "==> 3. Confirming unauthenticated /v1/me returns 401 with WWW-Authenticate"
status_unauth="$(curl -s -o /dev/null -w '%{http_code}' "${BASE_URL}/v1/me")"
if [[ "${status_unauth}" != "401" ]]; then
  echo "Expected HTTP 401 from unauthenticated /v1/me, got ${status_unauth}" >&2
  exit 1
fi

echo "==> 4. Bootstrapping two tenants via admin CLI inside backend container"
suffix="$(date +%s)-$$"
tenant_a="smoke-a-${suffix}"
tenant_b="smoke-b-${suffix}"

out_a="$(docker compose -f "${COMPOSE_PROJECT_DIR}/docker-compose.yml" exec -T backend /app/hookrelay admin create-tenant --name "${tenant_a}")"
key_a="$(printf '%s\n' "${out_a}" | awk -F= '/^api_key=/{print $2}')"
out_b="$(docker compose -f "${COMPOSE_PROJECT_DIR}/docker-compose.yml" exec -T backend /app/hookrelay admin create-tenant --name "${tenant_b}")"
key_b="$(printf '%s\n' "${out_b}" | awk -F= '/^api_key=/{print $2}')"

if [[ -z "${key_a}" || -z "${key_b}" ]]; then
  echo "Failed to extract provisioned API keys" >&2
  exit 1
fi

echo "==> 5. Verifying /v1/me and RateLimit headers"
curl -sf -D - -H "Authorization: Bearer ${key_a}" "${BASE_URL}/v1/me" | grep -iq '^ratelimit-limit:'

echo "==> 6. Verifying SSRF_ALLOW_HOSTS allows receiver and still blocks metadata"
ssrf_ok="$(curl -sf -X POST -H "Authorization: Bearer ${key_a}" -H 'Content-Type: application/json' \
  -d "{\"url\":\"${DELIVERY_TARGET_URL}/r/smoke-${suffix}\"}" "${BASE_URL}/v1/ssrf/check")"
echo "${ssrf_ok}" | grep -q '"allowed":true'

ssrf_meta="$(curl -sf -X POST -H "Authorization: Bearer ${key_a}" -H 'Content-Type: application/json' \
  -d '{"url":"http://169.254.169.254/latest/meta-data"}' "${BASE_URL}/v1/ssrf/check")"
echo "${ssrf_meta}" | grep -q '"allowed":false'

echo "==> 7. Registering endpoint for Tenant A, delivering signed webhook, verifying isolation (404)"
ep_json="$(curl -sf -X POST -H "Authorization: Bearer ${key_a}" -H 'Content-Type: application/json' \
  -d "{\"url\":\"${DELIVERY_TARGET_URL}/r/smoke-${suffix}\",\"event_types\":[\"smoke.ping\"]}" \
  "${BASE_URL}/v1/endpoints")"

ep_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"${ep_json}")"
ep_secret="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])' <<<"${ep_json}")"

curl -sf -X PUT -H 'Content-Type: application/json' \
  -d "{\"signing_secret\":\"${ep_secret}\",\"failure_rate\":0}" \
  "${RECEIVER_URL}/r/smoke-${suffix}/config" >/dev/null

cross_status="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${key_b}" "${BASE_URL}/v1/endpoints/${ep_id}")"
if [[ "${cross_status}" != "404" ]]; then
  echo "Expected 404 cross-tenant isolation, got ${cross_status}" >&2
  exit 1
fi

ev_json="$(curl -sf -X POST -H "Authorization: Bearer ${key_a}" -H 'Content-Type: application/json' \
  -d '{"type":"smoke.ping","data":{"ok":true}}' "${BASE_URL}/v1/events")"
del_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["deliveries"][0]["id"])' <<<"${ev_json}")"

for _ in $(seq 1 40); do
  del_state="$(curl -sf -H "Authorization: Bearer ${key_a}" "${BASE_URL}/v1/deliveries/${del_id}" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["state"])')"
  if [[ "${del_state}" == "succeeded" ]]; then
    break
  fi
  sleep 0.25
done

if [[ "${del_state}" != "succeeded" ]]; then
  echo "Delivery ${del_id} did not reach succeeded (got ${del_state})" >&2
  exit 1
fi

curl -sf "${RECEIVER_URL}/r/smoke-${suffix}/received" | grep -q '"signature_valid":true'

echo "SMOKE M4 PASS"
