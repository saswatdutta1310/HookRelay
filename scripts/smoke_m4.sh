#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${HOOKRELAY_URL:-http://localhost:8080}"
BASE_URL="${BASE_URL%/}"
FRONTEND_URL="${HOOKRELAY_FRONTEND_URL:-http://localhost:3000}"
FRONTEND_URL="${FRONTEND_URL%/}"
RECEIVER_URL="${HOOKRELAY_RECEIVER_URL:-http://localhost:9000}"
RECEIVER_URL="${RECEIVER_URL%/}"
DELIVERY_TARGET_URL="${HOOKRELAY_DELIVERY_TARGET_URL:-http://receiver:9000}"
DELIVERY_TARGET_URL="${DELIVERY_TARGET_URL%/}"
CHECK_FRONTEND="${HOOKRELAY_CHECK_FRONTEND:-true}"
COMPOSE_PROJECT_DIR="${COMPOSE_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'EOF'
Usage: ./scripts/smoke_m4.sh

Exercises the HookRelay Milestone 4 stack end-to-end:
  1. GET /healthz, /openapi.json, /docs/, optional frontend /, and /metrics
  2. Unauthenticated /v1/me -> 401 + WWW-Authenticate: Bearer
  3. Create two tenants via the backend admin CLI
  4. Auth lifecycle: GET /v1/me, POST/GET/DELETE /v1/api-keys, revoked -> 401, last_key -> 409
  5. SSRF_ALLOW_HOSTS dry-run checks via POST /v1/ssrf/check
  6. Send & deliver signed webhook + cross-tenant 404 isolation
  7. Per-key rate limit burst -> 429 + Retry-After + RateLimit-* headers
  8. Verify /metrics counters reflect live delivery & rate-limit without forbidden labels

Environment variables:
  HOOKRELAY_URL               Backend URL (default: http://localhost:8080)
  HOOKRELAY_FRONTEND_URL      Frontend URL (default: http://localhost:3000)
  HOOKRELAY_RECEIVER_URL      Test receiver control URL (default: http://localhost:9000)
  HOOKRELAY_DELIVERY_TARGET_URL  Target URL registered on HookRelay (default: http://receiver:9000)
  HOOKRELAY_CHECK_FRONTEND    Set to false to skip checking FRONTEND_URL (default: true)
  HOOKRELAY_ADMIN_CMD         Command prefix for admin CLI (default: docker compose exec -T backend /app/hookrelay)
EOF
  exit 0
fi

run_admin() {
  if [[ -n "${HOOKRELAY_ADMIN_CMD:-}" ]]; then
    # shellcheck disable=SC2086
    ${HOOKRELAY_ADMIN_CMD} admin "$@"
  else
    docker compose -f "${COMPOSE_PROJECT_DIR}/docker-compose.yml" exec -T backend /app/hookrelay admin "$@"
  fi
}

echo "==> 1. Waiting for HookRelay backend /healthz at ${BASE_URL}/healthz"
READY=0
for _ in $(seq 1 30); do
  if curl -sf "${BASE_URL}/healthz" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 1
done
if [[ "${READY}" -ne 1 ]]; then
  echo "Backend did not become healthy at ${BASE_URL}/healthz" >&2
  exit 1
fi
curl -sf "${BASE_URL}/healthz" | grep -q '"status":"ok"'

echo "==> 2. Checking public OpenAPI, Docs, Frontend, and /metrics"
curl -sf "${BASE_URL}/openapi.json" | python3 -c '
import json, sys
spec = json.load(sys.stdin)
assert spec["openapi"].startswith("3.1."), spec["openapi"]
for p in ("/v1/me", "/v1/api-keys", "/v1/endpoints", "/v1/events", "/metrics"):
    assert p in spec["paths"], f"missing {p} in OpenAPI"
'
curl -sf "${BASE_URL}/docs/" | grep -qi 'swagger-ui'
if [[ "${CHECK_FRONTEND}" == "true" ]]; then
  curl -sf "${FRONTEND_URL}/" >/dev/null
fi
curl -sf "${BASE_URL}/metrics" | grep -q 'hookrelay_http_requests_total'

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT INT TERM

echo "==> 3. Confirming unauthenticated /v1/me returns 401 with WWW-Authenticate: Bearer"
unauth_headers="${TMP_DIR}/unauth_headers.txt"
status_unauth="$(curl -s -D "${unauth_headers}" -o /dev/null -w '%{http_code}' "${BASE_URL}/v1/me")"
if [[ "${status_unauth}" != "401" ]]; then
  echo "Expected HTTP 401 from unauthenticated /v1/me, got ${status_unauth}" >&2
  exit 1
fi
if ! grep -iq '^www-authenticate: *bearer' "${unauth_headers}"; then
  echo "Missing WWW-Authenticate: Bearer header on 401 response" >&2
  cat "${unauth_headers}" >&2
  exit 1
fi

echo "==> 4. Bootstrapping two tenants via admin CLI"
suffix="$(date +%s)-$$"
tenant_a="smoke-a-${suffix}"
tenant_b="smoke-b-${suffix}"

out_a="$(run_admin create-tenant --name "${tenant_a}")"
key_a="$(printf '%s\n' "${out_a}" | awk -F= '/^api_key=/{print $2}')"
out_b="$(run_admin create-tenant --name "${tenant_b}")"
key_b="$(printf '%s\n' "${out_b}" | awk -F= '/^api_key=/{print $2}')"

if [[ -z "${key_a}" || -z "${key_b}" ]]; then
  echo "Failed to extract provisioned API keys" >&2
  exit 1
fi

echo "==> 5. Verifying /v1/me, RateLimit headers, and /v1/api-keys lifecycle"
me_hdr="${TMP_DIR}/me_headers.txt"
me_body="$(curl -sf -D "${me_hdr}" -H "Authorization: Bearer ${key_a}" "${BASE_URL}/v1/me")"
grep -iq '^ratelimit-limit:' "${me_hdr}"
grep -iq '^ratelimit-remaining:' "${me_hdr}"
rate_limit="$(awk -F': ' 'tolower($1)=="ratelimit-limit"{gsub(/\r/,"",$2); print $2}' "${me_hdr}")"

python3 - "${me_body}" "${tenant_a}" <<'PY'
import json, sys
me = json.loads(sys.argv[1])
assert me["tenant"]["name"] == sys.argv[2], me
assert me["api_key"]["prefix"], me
PY

key_a2_json="$(curl -sf -X POST -H "Authorization: Bearer ${key_a}" -H 'Content-Type: application/json' \
  -d '{"name":"smoke-secondary"}' "${BASE_URL}/v1/api-keys")"
key_a2_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"${key_a2_json}")"
key_a2_plain="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["key"])' <<<"${key_a2_json}")"

keys_list="$(curl -sf -H "Authorization: Bearer ${key_a}" "${BASE_URL}/v1/api-keys")"
python3 - "${keys_list}" "${key_a}" "${key_a2_plain}" <<'PY'
import json, sys
raw = sys.argv[1]
assert sys.argv[2] not in raw and sys.argv[3] not in raw, "plaintext key leaked in GET /v1/api-keys"
assert "key_hash" not in raw, "key_hash leaked in GET /v1/api-keys"
data = json.loads(raw)["data"]
assert len(data) == 2, data
PY

del_status="$(curl -s -o /dev/null -w '%{http_code}' -X DELETE -H "Authorization: Bearer ${key_a}" "${BASE_URL}/v1/api-keys/${key_a2_id}")"
if [[ "${del_status}" != "204" ]]; then
  echo "Expected 204 deleting secondary API key, got ${del_status}" >&2
  exit 1
fi
revoked_status="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${key_a2_plain}" "${BASE_URL}/v1/me")"
if [[ "${revoked_status}" != "401" ]]; then
  echo "Expected 401 using revoked API key, got ${revoked_status}" >&2
  exit 1
fi

primary_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["api_key"]["id"])' <<<"${me_body}")"
last_key_body="${TMP_DIR}/last_key_body.json"
last_key_status="$(curl -s -o "${last_key_body}" -w '%{http_code}' -X DELETE -H "Authorization: Bearer ${key_a}" "${BASE_URL}/v1/api-keys/${primary_id}")"
if [[ "${last_key_status}" != "409" ]] || ! grep -q '"last_key"' "${last_key_body}"; then
  echo "Expected 409 last_key revoking last active key, got ${last_key_status}: $(cat "${last_key_body}")" >&2
  exit 1
fi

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
  echo "Expected 404 cross-tenant isolation on /v1/endpoints/{id}, got ${cross_status}" >&2
  exit 1
fi

ev_json="$(curl -sf -X POST -H "Authorization: Bearer ${key_a}" -H 'Content-Type: application/json' \
  -d '{"type":"smoke.ping","data":{"ok":true}}' "${BASE_URL}/v1/events")"
ev_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["event"]["id"])' <<<"${ev_json}")"
del_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["deliveries"][0]["id"])' <<<"${ev_json}")"

for path in "/v1/events/${ev_id}" "/v1/deliveries/${del_id}" "/v1/deliveries/${del_id}/attempts"; do
  iso_status="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${key_b}" "${BASE_URL}${path}")"
  if [[ "${iso_status}" != "404" ]]; then
    echo "Expected 404 cross-tenant isolation on ${path}, got ${iso_status}" >&2
    exit 1
  fi
done

del_state=""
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

echo "==> 8. Verifying per-key rate limiting (429 + Retry-After + RateLimit-* headers)"
rl_key_json="$(curl -sf -X POST -H "Authorization: Bearer ${key_b}" -H 'Content-Type: application/json' \
  -d '{"name":"smoke-rl-burst"}' "${BASE_URL}/v1/api-keys")"
rl_key="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["key"])' <<<"${rl_key_json}")"

python3 - "${BASE_URL}/v1/me" "${rl_key}" "${rate_limit}" <<'PY'
import concurrent.futures
import json
import time
import urllib.error
import urllib.request
import sys

url, key, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
# Wait for the start of a fresh 1-second fixed window.
frac = time.time() % 1.0
if frac > 0.2:
    time.sleep(1.02 - frac)

def hit(_):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}"})
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, dict(resp.headers), resp.read().decode("utf-8")
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read().decode("utf-8")

total = limit + 20
with concurrent.futures.ThreadPoolExecutor(max_workers=24) as pool:
    results = list(pool.map(hit, range(total)))

ok_count = sum(1 for code, _, _ in results if code == 200)
limited = [(code, hdrs, body) for code, hdrs, body in results if code == 429]
assert ok_count > 0, f"expected some 200 responses, got {results[:5]}"
assert len(limited) > 0, f"expected 429 rate_limit_exceeded responses at limit={limit}, got statuses {[r[0] for r in results]}"

_, hdrs, body = limited[0]
lower_hdrs = {k.lower(): v for k, v in hdrs.items()}
assert lower_hdrs.get("retry-after") == "1", lower_hdrs
assert lower_hdrs.get("ratelimit-limit") == str(limit), lower_hdrs
assert lower_hdrs.get("ratelimit-remaining") == "0", lower_hdrs
parsed = json.loads(body)
assert parsed["error"]["code"] == "rate_limit_exceeded", parsed
PY

echo "==> 9. Verifying /metrics reflects live delivery & rate-limit without forbidden labels"
metrics_out="$(curl -sf "${BASE_URL}/metrics")"
python3 - "${metrics_out}" "${key_a}" "${key_b}" "${ep_id}" "${ev_id}" "${del_id}" <<'PY'
import sys
metrics, key_a, key_b, ep_id, ev_id, del_id = sys.argv[1:]

def counter_val(prefix):
    for line in metrics.splitlines():
        if line.startswith(prefix):
            return float(line.split()[-1])
    raise AssertionError(f"missing metric line starting with {prefix}")

assert counter_val('hookrelay_delivery_attempts_total{outcome="success"}') >= 1, metrics
assert counter_val('hookrelay_rate_limited_total') >= 1, metrics
for forbidden in ("tenant_id=", "endpoint_id=", "event_id=", "delivery_id=", "api_key_id=", key_a, key_b, ep_id, ev_id, del_id):
    assert forbidden not in metrics, f"forbidden token {forbidden} found in /metrics"
PY

echo "SMOKE M4 PASS"