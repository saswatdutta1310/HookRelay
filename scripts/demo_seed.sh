#!/usr/bin/env bash
set -euo pipefail

# HookRelay Deterministic Demo Seed
#
# Seeds a fresh HookRelay stack with a demo tenant, 4 endpoints, multiple events,
# succeeded deliveries, one retried delivery (failed then succeeded on retry),
# one dead delivery (exhausted max attempts), and one open circuit breaker.
#
# Required backend environment variables (for fast, reproducible seeding):
#   RETRY_SCHEDULE_SECS=1,1,1     Fast 1s retry schedule so retried & dead deliveries finish in ~10s
#   CB_FAILURE_THRESHOLD=9        Allows 8-attempt dead delivery without tripping its circuit, while
#                                 9 parallel failures trip the dedicated open-circuit endpoint
#   CB_OPEN_SECS=120              Keeps the open circuit open for 120s for inspection/screenshots
#   WORKER_POLL_MS=200            Fast worker polling
#   SSRF_ALLOW_HOSTS=receiver     Allow delivery to tools/receiver (add localhost,127.0.0.1 if local)
#
# Optional script environment variables:
#   HOOKRELAY_URL                 Backend URL (default: http://localhost:8080)
#   HOOKRELAY_RECEIVER_URL        Receiver control URL (default: http://localhost:9000)
#   HOOKRELAY_DELIVERY_TARGET_URL Target URL registered on endpoints (default: http://receiver:9000)
#   HOOKRELAY_ADMIN_CMD           Admin CLI prefix (default: docker compose exec -T backend /app/hookrelay)
#   DEMO_TENANT_NAME              Tenant name to create (default: demo)
#
# Example on a fresh Docker Compose stack:
#   docker compose -f docker-compose.yml -f docker-compose.demo.yml --profile app up -d --wait
#   ./scripts/demo_seed.sh

BASE_URL="${HOOKRELAY_URL:-http://localhost:8080}"
BASE_URL="${BASE_URL%/}"
RECEIVER_URL="${HOOKRELAY_RECEIVER_URL:-http://localhost:9000}"
RECEIVER_URL="${RECEIVER_URL%/}"
DELIVERY_TARGET_URL="${HOOKRELAY_DELIVERY_TARGET_URL:-http://receiver:9000}"
DELIVERY_TARGET_URL="${DELIVERY_TARGET_URL%/}"
DEMO_TENANT_NAME="${DEMO_TENANT_NAME:-demo}"
COMPOSE_PROJECT_DIR="${COMPOSE_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  sed -n '3,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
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

echo "==> Waiting for HookRelay backend at ${BASE_URL}/healthz"
for _ in $(seq 1 30); do
  if curl -sf "${BASE_URL}/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -sf "${BASE_URL}/healthz" >/dev/null

echo "==> Waiting for test receiver at ${RECEIVER_URL}/received"
for _ in $(seq 1 30); do
  if curl -sf "${RECEIVER_URL}/received" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -sf "${RECEIVER_URL}/received" >/dev/null

echo "==> Creating demo tenant '${DEMO_TENANT_NAME}'"
admin_out="$(run_admin create-tenant --name "${DEMO_TENANT_NAME}" --key-name "demo-seed")"
demo_api_key="$(printf '%s\n' "${admin_out}" | awk -F= '/^api_key=/{print $2}')"
demo_tenant_id="$(printf '%s\n' "${admin_out}" | awk -F= '/^tenant_id=/{print $2}')"

if [[ -z "${demo_api_key}" ]]; then
  echo "Failed to create demo tenant or extract API key" >&2
  exit 1
fi

echo "DEMO_API_KEY=${demo_api_key}"

create_endpoint() {
  local name="$1"
  local event_type="$2"
  local desc="$3"
  curl -sf -X POST \
    -H "Authorization: Bearer ${demo_api_key}" \
    -H 'Content-Type: application/json' \
    -d "{\"url\":\"${DELIVERY_TARGET_URL}/r/${name}\",\"description\":\"${desc}\",\"event_types\":${event_type}}" \
    "${BASE_URL}/v1/endpoints"
}

echo "==> Registering 4 demo endpoints"
ep_orders_json="$(create_endpoint "demo-orders" '["order.created","order.paid"]' "Healthy order webhooks")"
ep_orders_secret="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])' <<<"${ep_orders_json}")"
ep_orders_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"${ep_orders_json}")"

ep_fulfill_json="$(create_endpoint "demo-fulfillment" '["fulfillment.shipped"]' "Flaky fulfillment service (recovers on retry)")"
ep_fulfill_secret="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])' <<<"${ep_fulfill_json}")"
ep_fulfill_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"${ep_fulfill_json}")"

ep_legacy_json="$(create_endpoint "demo-legacy" '["invoice.overdue"]' "Legacy billing sink (exhausts retries -> dead)")"
ep_legacy_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"${ep_legacy_json}")"

ep_analytics_json="$(create_endpoint "demo-analytics" '["analytics.tracked"]' "Analytics collector (trips circuit breaker -> open)")"
ep_analytics_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"${ep_analytics_json}")"

echo "==> Configuring named receivers"
for r in demo-orders demo-fulfillment demo-legacy demo-analytics; do
  curl -sf -X DELETE "${RECEIVER_URL}/r/${r}/received" >/dev/null
done

curl -sf -X PUT -H 'Content-Type: application/json' \
  -d "{\"failure_rate\":0.0,\"latency_ms\":0,\"signing_secret\":\"${ep_orders_secret}\",\"reject_invalid\":true}" \
  "${RECEIVER_URL}/r/demo-orders/config" >/dev/null

curl -sf -X PUT -H 'Content-Type: application/json' \
  -d "{\"failure_rate\":1.0,\"fail_status\":503,\"latency_ms\":0,\"signing_secret\":\"${ep_fulfill_secret}\",\"reject_invalid\":true}" \
  "${RECEIVER_URL}/r/demo-fulfillment/config" >/dev/null

curl -sf -X PUT -H 'Content-Type: application/json' \
  -d '{"failure_rate":1.0,"fail_status":500,"latency_ms":0}' \
  "${RECEIVER_URL}/r/demo-legacy/config" >/dev/null

curl -sf -X PUT -H 'Content-Type: application/json' \
  -d '{"failure_rate":1.0,"fail_status":502,"latency_ms":0}' \
  "${RECEIVER_URL}/r/demo-analytics/config" >/dev/null

send_event() {
  local event_type="$1"
  local payload="$2"
  curl -sf -X POST \
    -H "Authorization: Bearer ${demo_api_key}" \
    -H 'Content-Type: application/json' \
    -d "{\"type\":\"${event_type}\",\"data\":${payload}}" \
    "${BASE_URL}/v1/events"
}

echo "==> Sending healthy events (order.created, order.paid)"
ev1_json="$(send_event "order.created" '{"order_id":"ord_1001","amount_cents":4900,"currency":"USD"}')"
del1_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["deliveries"][0]["id"])' <<<"${ev1_json}")"
ev2_json="$(send_event "order.paid" '{"order_id":"ord_1001","payment_method":"card"}')"
del2_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["deliveries"][0]["id"])' <<<"${ev2_json}")"

echo "==> Sending retried event (fulfillment.shipped: fails 503 once, then recovers)"
ev3_json="$(send_event "fulfillment.shipped" '{"order_id":"ord_1001","carrier":"ups","tracking":"1Z999AA10123456784"}')"
del3_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["deliveries"][0]["id"])' <<<"${ev3_json}")"

fail_fast_demo_env() {
  local reason="$1"
  echo "ERROR: ${reason}" >&2
  echo "Start the stack with docker-compose.demo.yml (RETRY_SCHEDULE_SECS=1,1,1 CB_FAILURE_THRESHOLD=9 CB_OPEN_SECS=120 WORKER_POLL_MS=200):" >&2
  echo "  docker compose -f docker-compose.yml -f docker-compose.demo.yml --profile app up -d --wait" >&2
  exit 1
}

check_retry_delay_fast() {
  local del_json="$1"
  local too_long
  too_long="$(python3 - "${del_json}" <<'PY'
import datetime, json, sys
d = json.loads(sys.argv[1])
nra = d.get("next_retry_at")
if d.get("state") == "retrying" and nra:
    dt = datetime.datetime.fromisoformat(nra.replace("Z", "+00:00"))
    now = datetime.datetime.now(datetime.timezone.utc)
    if (dt - now).total_seconds() > 4.0:
        print("1")
PY
)"
  if [[ "${too_long}" == "1" ]]; then
    fail_fast_demo_env "Backend retry delay exceeds 4s (RETRY_SCHEDULE_SECS is not set to 1,1,1)."
  fi
}

for _ in $(seq 1 40); do
  del3_info="$(curl -sf -H "Authorization: Bearer ${demo_api_key}" "${BASE_URL}/v1/deliveries/${del3_id}")"
  del3_attempts="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["attempt_count"])' <<<"${del3_info}")"
  if [[ "${del3_attempts}" -ge 1 ]]; then
    check_retry_delay_fast "${del3_info}"
    break
  fi
  sleep 0.2
done

curl -sf -X PUT -H 'Content-Type: application/json' \
  -d "{\"failure_rate\":0.0,\"latency_ms\":0,\"signing_secret\":\"${ep_fulfill_secret}\",\"reject_invalid\":true}" \
  "${RECEIVER_URL}/r/demo-fulfillment/config" >/dev/null

echo "==> Sending dead-letter event (invoice.overdue -> exhausts retries)"
ev4_json="$(send_event "invoice.overdue" '{"invoice_id":"inv_2048","days_overdue":30}')"
del4_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["deliveries"][0]["id"])' <<<"${ev4_json}")"

echo "==> Sending burst to trip circuit breaker on demo-analytics"
for i in $(seq 1 9); do
  send_event "analytics.tracked" "{\"event\":\"checkout.viewed\",\"seq\":${i}}" >/dev/null
done

wait_delivery_state() {
  local del_id="$1"
  local target_state="$2"
  local ep_id="${3:-}"
  local state=""
  local del_json=""
  for _ in $(seq 1 120); do
    del_json="$(curl -sf -H "Authorization: Bearer ${demo_api_key}" "${BASE_URL}/v1/deliveries/${del_id}")"
    state="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["state"])' <<<"${del_json}")"
    if [[ "${state}" == "${target_state}" ]]; then
      return 0
    fi
    if [[ "${target_state}" == "dead" ]]; then
      check_retry_delay_fast "${del_json}"
      if [[ -n "${ep_id}" ]]; then
        local ep_cb
        ep_cb="$(curl -sf -H "Authorization: Bearer ${demo_api_key}" "${BASE_URL}/v1/endpoints/${ep_id}" \
          | python3 -c 'import json,sys; print(json.load(sys.stdin)["circuit"]["state"])')"
        if [[ "${ep_cb}" != "closed" ]]; then
          fail_fast_demo_env "Endpoint ${ep_id} circuit opened (${ep_cb}) before delivery ${del_id} could reach 'dead' (CB_FAILURE_THRESHOLD is too low)."
        fi
      fi
    fi
    sleep 0.25
  done
  echo "Delivery ${del_id} did not reach state '${target_state}' (last: '${state}')" >&2
  return 1
}

echo "==> Waiting for seeded deliveries and circuit breaker to settle"
wait_delivery_state "${del1_id}" "succeeded"
wait_delivery_state "${del2_id}" "succeeded"
wait_delivery_state "${del3_id}" "succeeded"
wait_delivery_state "${del4_id}" "dead" "${ep_legacy_id}"

del3_attempts_final="$(curl -sf -H "Authorization: Bearer ${demo_api_key}" "${BASE_URL}/v1/deliveries/${del3_id}" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["attempt_count"])')"
if [[ "${del3_attempts_final}" -lt 2 ]]; then
  echo "Expected retried delivery ${del3_id} to have attempt_count >= 2, got ${del3_attempts_final}" >&2
  exit 1
fi

cb_state=""
for _ in $(seq 1 60); do
  cb_state="$(curl -sf -H "Authorization: Bearer ${demo_api_key}" "${BASE_URL}/v1/endpoints/${ep_analytics_id}" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["circuit"]["state"])')"
  if [[ "${cb_state}" == "open" ]]; then
    break
  fi
  sleep 0.25
done
if [[ "${cb_state}" != "open" ]]; then
  echo "Expected endpoint ${ep_analytics_id} circuit state 'open', got '${cb_state}'" >&2
  exit 1
fi

echo ""
echo "DEMO SEED COMPLETE"
echo "  tenant:            ${DEMO_TENANT_NAME} (${demo_tenant_id})"
echo "  ep_orders:         ${ep_orders_id} (succeeded: ${del1_id}, ${del2_id})"
echo "  ep_fulfillment:    ${ep_fulfill_id} (retried->succeeded: ${del3_id}, attempts=${del3_attempts_final})"
echo "  ep_legacy:         ${ep_legacy_id} (dead: ${del4_id})"
echo "  ep_analytics:      ${ep_analytics_id} (circuit=${cb_state})"
