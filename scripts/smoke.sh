#!/usr/bin/env bash
set -euo pipefail

# HookRelay Milestone 2 end-to-end smoke test.
# Usage:
#   ./scripts/smoke.sh
#   HOOKRELAY_URL=http://localhost:8080 ./scripts/smoke.sh

BASE_URL="${HOOKRELAY_URL:-http://127.0.0.1:8080}"
BASE_URL="${BASE_URL%/}"

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'EOF'
Usage: ./scripts/smoke.sh

Exercises the HookRelay Milestone 2 HTTP flow against a running backend:
  1. GET /healthz (verifies status=ok and redis=up|down)
  2. POST /v1/endpoints (against an ephemeral local mock receiver)
  3. GET /v1/endpoints/{id} (verifies secret is omitted)
  4. POST /v1/events with Idempotency-Key (202 Accepted, pending)
  5. Idempotent replay (200 OK + Idempotent-Replayed: true) and conflict (409)
  6. Poll GET /v1/deliveries/{id} until async worker delivers (succeeded)
  7. Verify mock receiver headers, GET /v1/events, GET /v1/deliveries, attempts, and GET /v1/stats

Environment variables:
  HOOKRELAY_URL       Base URL of the running backend (default: http://127.0.0.1:8080)
  HOOKRELAY_API_KEY   Optional Bearer API key (auto-provisioned via admin CLI if unset)
  DATABASE_URL        Used only when auto-provisioning an API key via admin CLI
EOF
  exit 0
fi

for cmd in curl python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: required command '$cmd' not found in PATH" >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TMP_DIR="$(mktemp -d)"
MOCK_PID=""
API_KEY="${HOOKRELAY_API_KEY:-}"
SKIP_AUTH=0

cleanup() {
  local exit_code=$?
  if [[ -n "$MOCK_PID" ]] && kill -0 "$MOCK_PID" >/dev/null 2>&1; then
    kill "$MOCK_PID" >/dev/null 2>&1 || true
    wait "$MOCK_PID" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
  exit "$exit_code"
}
trap cleanup EXIT INT TERM

log() {
  printf '[smoke] %s\n' "$*"
}

fail() {
  printf '[smoke] FAIL: %s\n' "$*" >&2
  exit 1
}

HTTP_STATUS=""
HTTP_BODY=""
HTTP_HEADERS=""

request() {
  local method="$1"
  local url="$2"
  local body="${3:-}"
  local extra_header="${4:-}"
  local resp_file="$TMP_DIR/response.json"
  local hdr_file="$TMP_DIR/headers.txt"
  local curl_exit=0

  local auth_args=()
  if [[ "$SKIP_AUTH" -eq 0 && -n "$API_KEY" && "$url" == "$BASE_URL/v1/"* ]]; then
    auth_args=(-H "Authorization: Bearer $API_KEY")
  fi

  if [[ -n "$body" && -n "$extra_header" ]]; then
    HTTP_STATUS="$(curl -sS -D "$hdr_file" -o "$resp_file" -w '%{http_code}' -X "$method" \
      -H 'content-type: application/json' \
      "${auth_args[@]}" \
      -H "$extra_header" \
      --data "$body" \
      "$url")" || curl_exit=$?
  elif [[ -n "$body" ]]; then
    HTTP_STATUS="$(curl -sS -D "$hdr_file" -o "$resp_file" -w '%{http_code}' -X "$method" \
      -H 'content-type: application/json' \
      "${auth_args[@]}" \
      --data "$body" \
      "$url")" || curl_exit=$?
  else
    HTTP_STATUS="$(curl -sS -D "$hdr_file" -o "$resp_file" -w '%{http_code}' -X "$method" \
      "${auth_args[@]}" \
      "$url")" || curl_exit=$?
  fi

  if [[ "$curl_exit" -ne 0 ]]; then
    fail "$method $url failed (curl exit $curl_exit). Is HookRelay running at $BASE_URL?"
  fi

  HTTP_BODY="$(cat "$resp_file")"
  HTTP_HEADERS="$(cat "$hdr_file")"
}

assert_status() {
  local expected="$1"
  local context="$2"
  if [[ "$HTTP_STATUS" != "$expected" ]]; then
    fail "$context: expected HTTP $expected, got HTTP $HTTP_STATUS. Body: $HTTP_BODY"
  fi
}

# Start an ephemeral local mock webhook receiver.
MOCK_PORT_FILE="$TMP_DIR/mock.port"
MOCK_LOG_FILE="$TMP_DIR/mock_requests.jsonl"

python3 - "$MOCK_PORT_FILE" "$MOCK_LOG_FILE" <<'PY' &
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port_file = sys.argv[1]
log_file = sys.argv[2]

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        entry = {
            "path": self.path,
            "headers": {k.lower(): v for k, v in self.headers.items()},
            "body": json.loads(raw) if raw else None,
        }
        with open(log_file, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")
        payload = b"smoke-ok"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format, *args):
        pass

server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(port_file, "w", encoding="utf-8") as fh:
    fh.write(str(server.server_port))
server.serve_forever()
PY
MOCK_PID=$!

for _ in $(seq 1 50); do
  if [[ -s "$MOCK_PORT_FILE" ]]; then
    break
  fi
  sleep 0.05
done
[[ -s "$MOCK_PORT_FILE" ]] || fail "mock webhook receiver failed to start"
MOCK_PORT="$(cat "$MOCK_PORT_FILE")"
MOCK_URL="http://127.0.0.1:${MOCK_PORT}/hook"
log "Mock receiver listening at $MOCK_URL"

# 1. Health check
log "1. Checking GET /healthz"
request GET "$BASE_URL/healthz"
assert_status 200 "GET /healthz"
python3 - "$HTTP_BODY" <<'PY' || fail "GET /healthz body mismatch: $HTTP_BODY"
import json, sys
data = json.loads(sys.argv[1])
assert data.get("status") == "ok", f"unexpected healthz payload: {data}"
assert data.get("redis") in ("up", "down"), f"unexpected healthz redis field: {data}"
PY

RUN_ID="$(python3 -c 'import uuid; print(uuid.uuid4())')"

# Ensure bearer API key is available (use HOOKRELAY_API_KEY or provision via admin CLI).
if [[ -z "$API_KEY" ]]; then
  DATABASE_URL="${DATABASE_URL:-postgres://hookrelay:hookrelay@localhost:5432/hookrelay}"
  ADMIN_OUT=""
  if [[ -x "$REPO_ROOT/backend/target/debug/hookrelay" ]]; then
    ADMIN_OUT="$(DATABASE_URL="$DATABASE_URL" "$REPO_ROOT/backend/target/debug/hookrelay" admin create-tenant --name "smoke-${RUN_ID}")"
  elif [[ -x "$REPO_ROOT/backend/target/release/hookrelay" ]]; then
    ADMIN_OUT="$(DATABASE_URL="$DATABASE_URL" "$REPO_ROOT/backend/target/release/hookrelay" admin create-tenant --name "smoke-${RUN_ID}")"
  elif command -v cargo >/dev/null 2>&1 && [[ -f "$REPO_ROOT/backend/Cargo.toml" ]]; then
    ADMIN_OUT="$(cd "$REPO_ROOT/backend" && DATABASE_URL="$DATABASE_URL" cargo run --quiet -- admin create-tenant --name "smoke-${RUN_ID}")"
  else
    fail "HOOKRELAY_API_KEY is not set and no hookrelay admin binary is available to provision a tenant"
  fi
  API_KEY="$(printf '%s\n' "$ADMIN_OUT" | awk -F= '/^api_key=/{print $2}')"
  [[ -n "$API_KEY" ]] || fail "failed to provision API key via admin create-tenant"
fi

# Verify unauthenticated /v1/me returns 401 and authenticated /v1/me succeeds.
SKIP_AUTH=1 request GET "$BASE_URL/v1/me"
assert_status 401 "unauthenticated GET /v1/me"
SKIP_AUTH=0
request GET "$BASE_URL/v1/me"
assert_status 200 "authenticated GET /v1/me"

# 2. Create endpoint
EVENT_TYPE="smoke.test.${RUN_ID}"
log "2. Creating endpoint via POST /v1/endpoints"
CREATE_EP_PAYLOAD="$(python3 - "$MOCK_URL" "$EVENT_TYPE" <<'PY'
import json, sys
print(json.dumps({
    "url": sys.argv[1],
    "description": "smoke test receiver",
    "event_types": [sys.argv[2]],
    "timeout_ms": 5000,
}))
PY
)"
request POST "$BASE_URL/v1/endpoints" "$CREATE_EP_PAYLOAD"
assert_status 201 "POST /v1/endpoints"
ENDPOINT_INFO="$(python3 - "$HTTP_BODY" "$MOCK_URL" "$EVENT_TYPE" <<'PY' || fail "POST /v1/endpoints assertion failed: $HTTP_BODY"
import json, sys
ep = json.loads(sys.argv[1])
assert ep["url"] == sys.argv[2], ep
assert ep["status"] == "active", ep
assert ep["timeout_ms"] == 5000, ep
assert ep["event_types"] == [sys.argv[3]], ep
assert isinstance(ep.get("secret"), str) and ep["secret"].startswith("whsec_"), ep
print(ep["id"])
print(ep["secret"])
PY
)"
ENDPOINT_ID="$(printf '%s\n' "$ENDPOINT_INFO" | sed -n '1p')"
ENDPOINT_SECRET="$(printf '%s\n' "$ENDPOINT_INFO" | sed -n '2p')"
log "   Created endpoint $ENDPOINT_ID"

# 3. Verify GET /v1/endpoints/{id} omits secret
log "3. Verifying GET /v1/endpoints/$ENDPOINT_ID omits secret"
request GET "$BASE_URL/v1/endpoints/$ENDPOINT_ID"
assert_status 200 "GET /v1/endpoints/{id}"
python3 - "$HTTP_BODY" "$ENDPOINT_ID" "$ENDPOINT_SECRET" <<'PY' || fail "GET /v1/endpoints/{id} assertion failed: $HTTP_BODY"
import json, sys
raw = sys.argv[1]
ep = json.loads(raw)
assert ep["id"] == sys.argv[2], ep
assert "secret" not in ep, ep
assert sys.argv[3] not in raw, "secret value appeared in GET endpoint response"
PY

# 4. Send event asynchronously with Idempotency-Key
IDEM_KEY="smoke-idem-${RUN_ID}"
log "4. Sending event via POST /v1/events (Idempotency-Key: $IDEM_KEY)"
CREATE_EVT_PAYLOAD="$(python3 - "$EVENT_TYPE" "$RUN_ID" <<'PY'
import json, sys
print(json.dumps({
    "type": sys.argv[1],
    "data": {"smoke": True, "run_id": sys.argv[2]},
}))
PY
)"
request POST "$BASE_URL/v1/events" "$CREATE_EVT_PAYLOAD" "Idempotency-Key: $IDEM_KEY"
assert_status 202 "POST /v1/events"
EVENT_DELIVERY_INFO="$(python3 - "$HTTP_BODY" "$ENDPOINT_ID" "$EVENT_TYPE" "$RUN_ID" <<'PY' || fail "POST /v1/events assertion failed: $HTTP_BODY"
import json, sys
resp = json.loads(sys.argv[1])
endpoint_id, event_type, run_id = sys.argv[2], sys.argv[3], sys.argv[4]
evt = resp["event"]
assert evt["type"] == event_type, evt
assert evt["data"] == {"smoke": True, "run_id": run_id}, evt
deliveries = [d for d in resp["deliveries"] if d["endpoint_id"] == endpoint_id]
assert len(deliveries) == 1, f"expected 1 matching delivery for {endpoint_id}, got {resp['deliveries']}"
d = deliveries[0]
assert d["state"] == "pending", d
assert d["attempt_count"] == 0, d
assert d["max_attempts"] == 8, d
print(evt["id"])
print(d["id"])
PY
)"
EVENT_ID="$(printf '%s\n' "$EVENT_DELIVERY_INFO" | sed -n '1p')"
DELIVERY_ID="$(printf '%s\n' "$EVENT_DELIVERY_INFO" | sed -n '2p')"
log "   Queued event $EVENT_ID with pending delivery $DELIVERY_ID"

# 5. Verify idempotent replay (200 + Idempotent-Replayed: true) and conflict (409)
log "5. Verifying Idempotency-Key replay and conflict"
request POST "$BASE_URL/v1/events" "$CREATE_EVT_PAYLOAD" "Idempotency-Key: $IDEM_KEY"
assert_status 200 "POST /v1/events replay"
python3 - "$HTTP_HEADERS" "$HTTP_BODY" "$EVENT_ID" <<'PY' || fail "Idempotent replay check failed"
import json, sys
headers, body, event_id = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3]
assert "idempotent-replayed: true" in headers.lower(), f"missing Idempotent-Replayed header: {headers}"
assert body["event"]["id"] == event_id, body
PY

CONFLICT_PAYLOAD="$(python3 - "$EVENT_TYPE" "$RUN_ID" <<'PY'
import json, sys
print(json.dumps({
    "type": sys.argv[1],
    "data": {"smoke": False, "run_id": sys.argv[2]},
}))
PY
)"
request POST "$BASE_URL/v1/events" "$CONFLICT_PAYLOAD" "Idempotency-Key: $IDEM_KEY"
assert_status 409 "POST /v1/events idempotency conflict"

# 6. Wait for background worker to deliver
log "6. Waiting for background worker to deliver $DELIVERY_ID"
SUCCEEDED=0
for _ in $(seq 1 60); do
  request GET "$BASE_URL/v1/deliveries/$DELIVERY_ID"
  assert_status 200 "GET /v1/deliveries/{id}"
  STATE="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["state"])' "$HTTP_BODY")"
  if [[ "$STATE" == "succeeded" ]]; then
    SUCCEEDED=1
    break
  fi
  sleep 0.1
done
[[ "$SUCCEEDED" -eq 1 ]] || fail "Delivery $DELIVERY_ID did not reach succeeded within timeout. Last body: $HTTP_BODY"

# 7. Verify mock receiver observed the exact webhook envelope and headers
log "7. Verifying outbound webhook headers and payload at mock receiver"
[[ -s "$MOCK_LOG_FILE" ]] || fail "mock receiver recorded no requests"
python3 - "$MOCK_LOG_FILE" "$EVENT_ID" "$DELIVERY_ID" "$EVENT_TYPE" "$RUN_ID" <<'PY' || fail "mock receiver request mismatch"
import json, sys
log_file, event_id, delivery_id, event_type, run_id = sys.argv[1:]
with open(log_file, encoding="utf-8") as fh:
    entries = [json.loads(line) for line in fh if line.strip()]
assert len(entries) == 1, f"expected 1 webhook call, got {len(entries)}"
req = entries[0]
hdrs = req["headers"]
assert req["path"] == "/hook", req
assert hdrs.get("webhook-id") == f"evt_{event_id}", hdrs
assert hdrs.get("hookrelay-delivery-id") == delivery_id, hdrs
assert hdrs.get("hookrelay-attempt") == "1", hdrs
assert hdrs.get("content-type", "").startswith("application/json"), hdrs
assert hdrs.get("user-agent", "").startswith("HookRelay/"), hdrs
body = req["body"]
assert body["type"] == event_type, body
assert body["data"] == {"smoke": True, "run_id": run_id}, body
assert isinstance(body.get("timestamp"), str) and len(body["timestamp"]) > 0, body
PY

# 8. List events, deliveries, attempts, and stats
log "8. Checking GET /v1/events, /v1/deliveries, /attempts, and /v1/stats"
request GET "$BASE_URL/v1/events?limit=20"
assert_status 200 "GET /v1/events"
python3 - "$HTTP_BODY" "$EVENT_ID" <<'PY' || fail "GET /v1/events assertion failed: $HTTP_BODY"
import json, sys
page = json.loads(sys.argv[1])
event_id = sys.argv[2]
matches = [e for e in page["data"] if e["id"] == event_id]
assert len(matches) == 1, f"event {event_id} missing from GET /v1/events"
counts = matches[0]["delivery_counts"]
assert counts["succeeded"] >= 1, counts
for k in ("pending", "delivering", "retrying", "succeeded", "dead"):
    assert k in counts, counts
PY

request GET "$BASE_URL/v1/deliveries/$DELIVERY_ID/attempts"
assert_status 200 "GET /v1/deliveries/{id}/attempts"
python3 - "$HTTP_BODY" "$DELIVERY_ID" <<'PY' || fail "GET /v1/deliveries/{id}/attempts assertion failed: $HTTP_BODY"
import json, sys
resp = json.loads(sys.argv[1])
attempts = resp["data"]
assert len(attempts) == 1, resp
a = attempts[0]
assert a["delivery_id"] == sys.argv[2], a
assert a["attempt_no"] == 1, a
assert a["http_status"] == 200, a
assert a["error_class"] == "none", a
assert a["response_snippet"] == "smoke-ok", a
assert a["next_retry_at"] is None, a
PY

request GET "$BASE_URL/v1/stats"
assert_status 200 "GET /v1/stats"
python3 - "$HTTP_BODY" <<'PY' || fail "GET /v1/stats assertion failed: $HTTP_BODY"
import json, sys
stats = json.loads(sys.argv[1])
d = stats["deliveries"]
for k in ("pending", "delivering", "retrying", "succeeded", "dead"):
    assert isinstance(d[k], int), stats
assert d["succeeded"] >= 1, stats
PY

log "PASS: All Milestone 2 smoke checks succeeded!"
