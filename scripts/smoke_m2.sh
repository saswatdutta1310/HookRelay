#!/usr/bin/env bash
set -euo pipefail

# HookRelay Milestone 2 full demo-flow smoke test.
# Exercises:
#   - /healthz and /v1/stats
#   - Chaos receiver failure (100% 503) -> retries -> dead (8 attempts)
#   - Idempotency-Key (202 -> 200 Idempotent-Replayed: true -> 409 idempotency_conflict)
#   - Dead-letter inspection, 404/409 replay errors, single replay, and bulk replay
#   - Attempt history preservation (9 attempts) and final recovery to succeeded (200 OK)

BASE_URL="${HOOKRELAY_URL:-http://127.0.0.1:8080}"
BASE_URL="${BASE_URL%/}"
SPAWN_BACKEND="${SMOKE_SPAWN_BACKEND:-false}"
DEAD_TIMEOUT_SECS="${SMOKE_DEAD_TIMEOUT_SECS:-60}"
SUCCEED_TIMEOUT_SECS="${SMOKE_SUCCEED_TIMEOUT_SECS:-30}"

usage() {
  cat <<'EOF'
Usage: ./scripts/smoke_m2.sh [--spawn-backend]

Exercises the full HookRelay Milestone 2 demo flow:
  1. GET /healthz and GET /v1/stats
  2. POST /v1/endpoints targeting an ephemeral local chaos receiver (initially 100% 503)
  3. POST /v1/events with Idempotency-Key (202), replay (200 + Idempotent-Replayed: true), conflict (409)
  4. Send a second event and wait for both deliveries to exhaust 8 attempts into 'dead'
  5. Verify GET /v1/deliveries/{id}/attempts (8 failed attempts), GET /v1/deliveries?state=dead, GET /v1/stats
  6. Verify POST /v1/deliveries/{missing}/replay returns 404 not_found
  7. Flip chaos receiver to healthy (200 OK)
  8. Single replay POST /v1/deliveries/{idA}/replay -> succeeded (9 preserved attempts) + 409 invalid_state on repeat
  9. Bulk replay POST /v1/deliveries/replay {"endpoint_id": ...} -> delivery B succeeded

Options:
  --spawn-backend   Build/run backend/target/debug/hookrelay on a free local port with
                    RETRY_SCHEDULE_SECS=1,1,1,1,1,1,1 and WORKER_POLL_MS=100 (requires Postgres & Redis)
  -h, --help        Show this help text

Environment variables:
  HOOKRELAY_URL             Base URL of a running backend (default: http://127.0.0.1:8080;
                            tip: start it with RETRY_SCHEDULE_SECS=1,1,1,1,1,1,1 for ~8s exhaustion)
  HOOKRELAY_API_KEY         Optional Bearer API key (auto-provisioned via admin CLI if unset)
  SMOKE_SPAWN_BACKEND       Set to true to behave like --spawn-backend
  SMOKE_DEAD_TIMEOUT_SECS   Max seconds to wait for 8 attempts to reach 'dead' (default: 60)
  SMOKE_SUCCEED_TIMEOUT_SECS Max seconds to wait for replayed deliveries to succeed (default: 30)
  DATABASE_URL              Used when --spawn-backend is set (default: postgres://hookrelay:hookrelay@localhost:5432/hookrelay)
  REDIS_URL                 Used when --spawn-backend is set (default: redis://localhost:6379)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --spawn-backend)
      SPAWN_BACKEND="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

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
BACKEND_PID=""
API_KEY="${HOOKRELAY_API_KEY:-}"
SKIP_AUTH=0

cleanup() {
  local exit_code=$?
  if [[ -n "$BACKEND_PID" ]] && kill -0 "$BACKEND_PID" >/dev/null 2>&1; then
    kill -TERM "$BACKEND_PID" >/dev/null 2>&1 || true
    wait "$BACKEND_PID" >/dev/null 2>&1 || true
  fi
  if [[ -n "$MOCK_PID" ]] && kill -0 "$MOCK_PID" >/dev/null 2>&1; then
    kill "$MOCK_PID" >/dev/null 2>&1 || true
    wait "$MOCK_PID" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
  exit "$exit_code"
}
trap cleanup EXIT INT TERM

log() {
  printf '[smoke_m2] %s\n' "$*"
}

fail() {
  printf '[smoke_m2] FAIL: %s\n' "$*" >&2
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

if [[ "$SPAWN_BACKEND" == "true" ]]; then
  command -v cargo >/dev/null 2>&1 || fail "cargo is required for --spawn-backend"
  BACKEND_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  BACKEND_BIN="$REPO_ROOT/backend/target/debug/hookrelay"
  if [[ ! -x "$BACKEND_BIN" ]]; then
    log "Building backend binary for --spawn-backend..."
    (cd "$REPO_ROOT/backend" && cargo build)
  fi
  DATABASE_URL="${DATABASE_URL:-postgres://hookrelay:hookrelay@localhost:5432/hookrelay}"
  REDIS_URL="${REDIS_URL:-redis://localhost:6379}"
  BIND_ADDR="127.0.0.1:${BACKEND_PORT}"
  BASE_URL="http://${BIND_ADDR}"
  BACKEND_LOG="$TMP_DIR/backend.log"
  log "Starting ephemeral backend at $BASE_URL (RETRY_SCHEDULE_SECS=1,1,1,1,1,1,1)"
  DATABASE_URL="$DATABASE_URL" \
  REDIS_URL="$REDIS_URL" \
  BIND_ADDR="$BIND_ADDR" \
  RUST_LOG="${RUST_LOG:-info,hookrelay=debug}" \
  ALLOW_PRIVATE_TARGETS=true \
  CB_FAILURE_THRESHOLD=100 \
  WORKER_ENABLED=true \
  WORKER_POLL_MS=100 \
  RETRY_SCHEDULE_SECS="1,1,1,1,1,1,1" \
    "$BACKEND_BIN" >"$BACKEND_LOG" 2>&1 &
  BACKEND_PID=$!

  READY=0
  for _ in $(seq 1 100); do
    if curl -fsS "$BASE_URL/healthz" >/dev/null 2>&1; then
      READY=1
      break
    fi
    if ! kill -0 "$BACKEND_PID" >/dev/null 2>&1; then
      cat "$BACKEND_LOG" >&2 || true
      fail "spawned backend exited early"
    fi
    sleep 0.1
  done
  [[ "$READY" -eq 1 ]] || {
    cat "$BACKEND_LOG" >&2 || true
    fail "spawned backend did not become ready at $BASE_URL/healthz"
  }
fi

# Start an ephemeral local chaos webhook receiver supporting PUT /r/demo/config and GET /r/demo/received.
MOCK_PORT_FILE="$TMP_DIR/mock.port"
MOCK_LOG_FILE="$TMP_DIR/mock_requests.jsonl"

python3 - "$MOCK_PORT_FILE" "$MOCK_LOG_FILE" <<'PY' &
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port_file = sys.argv[1]
log_file = sys.argv[2]
lock = threading.Lock()
config = {"failure_rate": 1.0, "fail_status": 503}

class Handler(BaseHTTPRequestHandler):
    def do_PUT(self):
        if self.path != "/r/demo/config":
            self.send_response(404)
            self.end_headers()
            return
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        patch = json.loads(raw) if raw else {}
        with lock:
            if "failure_rate" in patch:
                config["failure_rate"] = float(patch["failure_rate"])
            if "fail_status" in patch:
                config["fail_status"] = int(patch["fail_status"])
            body = json.dumps(config).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        with lock:
            should_fail = config["failure_rate"] >= 0.5
            status = config["fail_status"] if should_fail else 200
        entry = {
            "path": self.path,
            "status": status,
            "headers": {k.lower(): v for k, v in self.headers.items()},
            "body": json.loads(raw) if raw else None,
        }
        with lock:
            with open(log_file, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry) + "\n")
        payload = b"chaos-fail" if status >= 400 else b"chaos-ok"
        self.send_response(status)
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
[[ -s "$MOCK_PORT_FILE" ]] || fail "chaos mock receiver failed to start"
MOCK_PORT="$(cat "$MOCK_PORT_FILE")"
MOCK_URL="http://127.0.0.1:${MOCK_PORT}/r/demo"
MOCK_CONFIG_URL="http://127.0.0.1:${MOCK_PORT}/r/demo/config"
log "Chaos mock receiver listening at $MOCK_URL (initial: 100% HTTP 503)"

RUN_ID="$(python3 -c 'import uuid; print(uuid.uuid4())')"

if [[ -z "$API_KEY" ]]; then
  DATABASE_URL="${DATABASE_URL:-postgres://hookrelay:hookrelay@localhost:5432/hookrelay}"
  ADMIN_OUT=""
  if [[ -x "$REPO_ROOT/backend/target/debug/hookrelay" ]]; then
    ADMIN_OUT="$(DATABASE_URL="$DATABASE_URL" "$REPO_ROOT/backend/target/debug/hookrelay" admin create-tenant --name "smoke-m2-${RUN_ID}")"
  elif [[ -x "$REPO_ROOT/backend/target/release/hookrelay" ]]; then
    ADMIN_OUT="$(DATABASE_URL="$DATABASE_URL" "$REPO_ROOT/backend/target/release/hookrelay" admin create-tenant --name "smoke-m2-${RUN_ID}")"
  elif command -v cargo >/dev/null 2>&1 && [[ -f "$REPO_ROOT/backend/Cargo.toml" ]]; then
    ADMIN_OUT="$(cd "$REPO_ROOT/backend" && DATABASE_URL="$DATABASE_URL" cargo run --quiet -- admin create-tenant --name "smoke-m2-${RUN_ID}")"
  else
    fail "HOOKRELAY_API_KEY is not set and no hookrelay admin binary is available to provision a tenant"
  fi
  API_KEY="$(printf '%s\n' "$ADMIN_OUT" | awk -F= '/^api_key=/{print $2}')"
  [[ -n "$API_KEY" ]] || fail "failed to provision API key via admin create-tenant"
fi

# 1. Check /healthz, auth rejection/acceptance, and /v1/stats
log "1. Checking GET /healthz, bearer auth, and GET /v1/stats"
request GET "$BASE_URL/healthz"
assert_status 200 "GET /healthz"
python3 - "$HTTP_BODY" <<'PY' || fail "GET /healthz body mismatch: $HTTP_BODY"
import json, sys
data = json.loads(sys.argv[1])
assert data.get("status") == "ok", data
assert data.get("redis") in ("up", "down"), data
PY

SKIP_AUTH=1 request GET "$BASE_URL/v1/me"
assert_status 401 "unauthenticated GET /v1/me"
SKIP_AUTH=0
request GET "$BASE_URL/v1/me"
assert_status 200 "authenticated GET /v1/me"

request GET "$BASE_URL/v1/stats"
assert_status 200 "GET /v1/stats"
python3 - "$HTTP_BODY" <<'PY' || fail "GET /v1/stats body mismatch: $HTTP_BODY"
import json, sys
stats = json.loads(sys.argv[1])
for k in ("pending", "delivering", "retrying", "succeeded", "dead"):
    assert isinstance(stats["deliveries"][k], int), stats
PY

# 2. Register endpoint and confirm secret is omitted on GET
EVENT_TYPE="smoke.m2.${RUN_ID}"
log "2. Creating endpoint via POST /v1/endpoints for $EVENT_TYPE"
CREATE_EP_PAYLOAD="$(python3 - "$MOCK_URL" "$EVENT_TYPE" <<'PY'
import json, sys
print(json.dumps({
    "url": sys.argv[1],
    "description": "M2 demo smoke receiver",
    "event_types": [sys.argv[2]],
    "timeout_ms": 5000,
}))
PY
)"
request POST "$BASE_URL/v1/endpoints" "$CREATE_EP_PAYLOAD"
assert_status 201 "POST /v1/endpoints"
EP_INFO="$(python3 - "$HTTP_BODY" <<'PY' || fail "POST /v1/endpoints parse failed: $HTTP_BODY"
import json, sys
ep = json.loads(sys.argv[1])
assert isinstance(ep.get("secret"), str) and ep["secret"].startswith("whsec_"), ep
print(ep["id"])
print(ep["secret"])
PY
)"
ENDPOINT_ID="$(printf '%s\n' "$EP_INFO" | sed -n '1p')"
ENDPOINT_SECRET="$(printf '%s\n' "$EP_INFO" | sed -n '2p')"

request GET "$BASE_URL/v1/endpoints/$ENDPOINT_ID"
assert_status 200 "GET /v1/endpoints/{id}"
python3 - "$HTTP_BODY" "$ENDPOINT_SECRET" <<'PY' || fail "secret leaked in GET /v1/endpoints/{id}"
import json, sys
raw = sys.argv[1]
ep = json.loads(raw)
assert "secret" not in ep, ep
assert sys.argv[2] not in raw
PY

# 3. Send event A with Idempotency-Key -> replay -> conflict
IDEM_KEY="smoke-m2-idem-${RUN_ID}"
log "3. Testing POST /v1/events Idempotency-Key (202 -> 200 replay -> 409 conflict)"
EVT_A_PAYLOAD="$(python3 - "$EVENT_TYPE" "$RUN_ID" <<'PY'
import json, sys
print(json.dumps({
    "type": sys.argv[1],
    "data": {"seq": 1, "run_id": sys.argv[2]},
}))
PY
)"
request POST "$BASE_URL/v1/events" "$EVT_A_PAYLOAD" "Idempotency-Key: $IDEM_KEY"
assert_status 202 "POST /v1/events event A"
INFO_A="$(python3 - "$HTTP_BODY" "$ENDPOINT_ID" <<'PY' || fail "event A response mismatch: $HTTP_BODY"
import json, sys
resp = json.loads(sys.argv[1])
matches = [d for d in resp["deliveries"] if d["endpoint_id"] == sys.argv[2]]
assert len(matches) == 1, resp
d = matches[0]
assert d["state"] == "pending", d
assert d["attempt_count"] == 0, d
assert d["max_attempts"] == 8, d
print(resp["event"]["id"])
print(d["id"])
PY
)"
EVENT_A_ID="$(printf '%s\n' "$INFO_A" | sed -n '1p')"
DEL_A_ID="$(printf '%s\n' "$INFO_A" | sed -n '2p')"

# Reordered JSON keys with same Idempotency-Key -> 200 OK + Idempotent-Replayed: true
EVT_A_REORDERED="$(python3 - "$EVENT_TYPE" "$RUN_ID" <<'PY'
import json, sys
print(json.dumps({
    "data": {"run_id": sys.argv[2], "seq": 1},
    "type": sys.argv[1],
}))
PY
)"
request POST "$BASE_URL/v1/events" "$EVT_A_REORDERED" "Idempotency-Key: $IDEM_KEY"
assert_status 200 "POST /v1/events idempotent replay"
python3 - "$HTTP_HEADERS" "$HTTP_BODY" "$EVENT_A_ID" <<'PY' || fail "idempotent replay assertion failed"
import json, sys
headers, body, ev_id = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3]
assert "idempotent-replayed: true" in headers.lower(), headers
assert body["event"]["id"] == ev_id, body
PY

# Same key, different payload -> 409 idempotency_conflict
EVT_A_CONFLICT="$(python3 - "$EVENT_TYPE" "$RUN_ID" <<'PY'
import json, sys
print(json.dumps({
    "type": sys.argv[1],
    "data": {"seq": 999, "run_id": sys.argv[2]},
}))
PY
)"
request POST "$BASE_URL/v1/events" "$EVT_A_CONFLICT" "Idempotency-Key: $IDEM_KEY"
assert_status 409 "POST /v1/events idempotency conflict"
python3 - "$HTTP_BODY" <<'PY' || fail "expected idempotency_conflict error code: $HTTP_BODY"
import json, sys
err = json.loads(sys.argv[1])
assert err["error"]["code"] == "idempotency_conflict", err
PY

# 4. Send event B (for bulk replay verification)
log "4. Sending event B and waiting for deliveries A and B to reach 'dead' (8 attempts each)"
EVT_B_PAYLOAD="$(python3 - "$EVENT_TYPE" "$RUN_ID" <<'PY'
import json, sys
print(json.dumps({
    "type": sys.argv[1],
    "data": {"seq": 2, "run_id": sys.argv[2]},
}))
PY
)"
request POST "$BASE_URL/v1/events" "$EVT_B_PAYLOAD"
assert_status 202 "POST /v1/events event B"
DEL_B_ID="$(python3 - "$HTTP_BODY" "$ENDPOINT_ID" <<'PY' || fail "event B response mismatch: $HTTP_BODY"
import json, sys
resp = json.loads(sys.argv[1])
matches = [d for d in resp["deliveries"] if d["endpoint_id"] == sys.argv[2]]
assert len(matches) == 1, resp
print(matches[0]["id"])
PY
)"

DEAD_OK=0
ITERATIONS=$(( DEAD_TIMEOUT_SECS * 2 ))
for _ in $(seq 1 "$ITERATIONS"); do
  request GET "$BASE_URL/v1/deliveries/$DEL_A_ID"
  assert_status 200 "GET /v1/deliveries/$DEL_A_ID"
  BODY_A="$HTTP_BODY"

  request GET "$BASE_URL/v1/deliveries/$DEL_B_ID"
  assert_status 200 "GET /v1/deliveries/$DEL_B_ID"
  BODY_B="$HTTP_BODY"

  STATUS_CHECK="$(python3 - "$BODY_A" "$BODY_B" <<'PY'
import json, sys
from datetime import datetime, timezone
a = json.loads(sys.argv[1])
b = json.loads(sys.argv[2])
if a["state"] == "dead" and b["state"] == "dead":
    print("BOTH_DEAD")
else:
    # Detect multi-minute backoff schedules early so users get an actionable message.
    for d in (a, b):
        if d["state"] == "retrying" and d.get("next_attempt_at"):
            dt = datetime.fromisoformat(d["next_attempt_at"].replace("Z", "+00:00"))
            delta = (dt - datetime.now(timezone.utc)).total_seconds()
            if delta > 120:
                print(f"TOO_SLOW:{int(delta)}")
                sys.exit(0)
    print("WAITING")
PY
)"
  if [[ "$STATUS_CHECK" == "BOTH_DEAD" ]]; then
    DEAD_OK=1
    break
  elif [[ "$STATUS_CHECK" == TOO_SLOW:* ]]; then
    WAIT_SECS="${STATUS_CHECK#TOO_SLOW:}"
    fail "Backend next_attempt_at is ${WAIT_SECS}s away (default RETRY_SCHEDULE_SECS). Restart backend with RETRY_SCHEDULE_SECS=1,1,1,1,1,1,1 or run ./scripts/smoke_m2.sh --spawn-backend"
  fi
  sleep 0.5
done
[[ "$DEAD_OK" -eq 1 ]] || fail "Deliveries did not reach 'dead' within ${DEAD_TIMEOUT_SECS}s. Last B: $HTTP_BODY"

# 5. Inspect dead-letter deliveries, attempt history, and stats
log "5. Verifying dead-letter state, 8 failed attempts, and /v1/stats"
for DID in "$DEL_A_ID" "$DEL_B_ID"; do
  request GET "$BASE_URL/v1/deliveries/$DID"
  assert_status 200 "GET dead delivery"
  python3 - "$HTTP_BODY" <<'PY' || fail "dead delivery assertions failed: $HTTP_BODY"
import json, sys
d = json.loads(sys.argv[1])
assert d["state"] == "dead", d
assert d["attempt_count"] == 8, d
assert d["max_attempts"] == 8, d
assert d["last_http_status"] == 503, d
assert d["last_error_class"] == "http_5xx", d
assert d["next_attempt_at"] is None, d
PY

  request GET "$BASE_URL/v1/deliveries/$DID/attempts"
  assert_status 200 "GET dead delivery attempts"
  python3 - "$HTTP_BODY" <<'PY' || fail "dead delivery attempts assertions failed: $HTTP_BODY"
import json, sys
attempts = json.loads(sys.argv[1])["data"]
assert len(attempts) == 8, len(attempts)
for i, a in enumerate(attempts):
    assert a["attempt_no"] == i + 1, a
    assert a["http_status"] == 503, a
    assert a["error_class"] == "http_5xx", a
    if i < 7:
        assert a["next_retry_at"] is not None, a
    else:
        assert a["next_retry_at"] is None, a
PY
done

request GET "$BASE_URL/v1/deliveries?endpoint_id=$ENDPOINT_ID&state=dead"
assert_status 200 "GET /v1/deliveries?state=dead"
python3 - "$HTTP_BODY" "$DEL_A_ID" "$DEL_B_ID" <<'PY' || fail "dead filter list mismatch: $HTTP_BODY"
import json, sys
ids = {d["id"] for d in json.loads(sys.argv[1])["data"]}
assert sys.argv[2] in ids and sys.argv[3] in ids, ids
PY

request GET "$BASE_URL/v1/stats"
assert_status 200 "GET /v1/stats with dead deliveries"
python3 - "$HTTP_BODY" <<'PY' || fail "stats dead count mismatch: $HTTP_BODY"
import json, sys
stats = json.loads(sys.argv[1])
assert stats["deliveries"]["dead"] >= 2, stats
PY

# 6. Verify 404 replay on missing UUID
MISSING_ID="$(python3 -c 'import uuid; print(uuid.uuid4())')"
log "6. Verifying 404 not_found on missing replay ID ($MISSING_ID)"
request POST "$BASE_URL/v1/deliveries/$MISSING_ID/replay"
assert_status 404 "POST /v1/deliveries/{missing}/replay"
python3 - "$HTTP_BODY" <<'PY' || fail "expected not_found error code: $HTTP_BODY"
import json, sys
err = json.loads(sys.argv[1])
assert err["error"]["code"] == "not_found", err
PY

# 7. Flip chaos receiver to healthy (200 OK)
log "7. Flipping chaos receiver to healthy (failure_rate=0.0 -> 200 OK)"
request PUT "$MOCK_CONFIG_URL" '{"failure_rate":0.0,"fail_status":503}'
assert_status 200 "PUT /r/demo/config healthy"

# 8. Single replay of delivery A -> succeeded (9 preserved attempts) + 409 invalid_state on repeat
log "8. Single replay of delivery $DEL_A_ID and verifying 9 preserved attempts + 409 on non-dead"
request POST "$BASE_URL/v1/deliveries/$DEL_A_ID/replay"
assert_status 200 "POST /v1/deliveries/{id}/replay"
python3 - "$HTTP_BODY" <<'PY' || fail "single replay response mismatch: $HTTP_BODY"
import json, sys
d = json.loads(sys.argv[1])
assert d["state"] == "pending", d
assert d["attempt_count"] == 8, d
assert d["max_attempts"] == 16, d
assert d["next_attempt_at"] is not None, d
PY

SUCCEED_A=0
for _ in $(seq 1 $(( SUCCEED_TIMEOUT_SECS * 4 ))); do
  request GET "$BASE_URL/v1/deliveries/$DEL_A_ID"
  assert_status 200 "GET replayed delivery A"
  STATE_A="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["state"])' "$HTTP_BODY")"
  if [[ "$STATE_A" == "succeeded" ]]; then
    SUCCEED_A=1
    break
  fi
  sleep 0.25
done
[[ "$SUCCEED_A" -eq 1 ]] || fail "Single-replayed delivery $DEL_A_ID did not succeed within ${SUCCEED_TIMEOUT_SECS}s. Last: $HTTP_BODY"

request GET "$BASE_URL/v1/deliveries/$DEL_A_ID/attempts"
assert_status 200 "GET attempts after single replay"
python3 - "$HTTP_BODY" <<'PY' || fail "attempts after single replay mismatch: $HTTP_BODY"
import json, sys
attempts = json.loads(sys.argv[1])["data"]
assert len(attempts) == 9, len(attempts)
assert attempts[8]["attempt_no"] == 9, attempts[8]
assert attempts[8]["http_status"] == 200, attempts[8]
assert attempts[8]["error_class"] == "none", attempts[8]
PY

request POST "$BASE_URL/v1/deliveries/$DEL_A_ID/replay"
assert_status 409 "POST /v1/deliveries/{succeeded}/replay"
python3 - "$HTTP_BODY" <<'PY' || fail "expected 409 invalid_state: $HTTP_BODY"
import json, sys
err = json.loads(sys.argv[1])
assert err["error"]["code"] == "invalid_state", err
PY

# 9. Bulk replay remaining dead deliveries for endpoint -> delivery B succeeds
log "9. Bulk replaying remaining dead deliveries for endpoint $ENDPOINT_ID"
BULK_PAYLOAD="$(python3 - "$ENDPOINT_ID" <<'PY'
import json, sys
print(json.dumps({"endpoint_id": sys.argv[1]}))
PY
)"
request POST "$BASE_URL/v1/deliveries/replay" "$BULK_PAYLOAD"
assert_status 200 "POST /v1/deliveries/replay"
python3 - "$HTTP_BODY" <<'PY' || fail "bulk replay count mismatch: $HTTP_BODY"
import json, sys
resp = json.loads(sys.argv[1])
assert resp["replayed"] == 1, resp
PY

SUCCEED_B=0
for _ in $(seq 1 $(( SUCCEED_TIMEOUT_SECS * 4 ))); do
  request GET "$BASE_URL/v1/deliveries/$DEL_B_ID"
  assert_status 200 "GET bulk-replayed delivery B"
  STATE_B="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["state"])' "$HTTP_BODY")"
  if [[ "$STATE_B" == "succeeded" ]]; then
    SUCCEED_B=1
    break
  fi
  sleep 0.25
done
[[ "$SUCCEED_B" -eq 1 ]] || fail "Bulk-replayed delivery $DEL_B_ID did not succeed within ${SUCCEED_TIMEOUT_SECS}s. Last: $HTTP_BODY"

request GET "$BASE_URL/v1/stats"
assert_status 200 "GET /v1/stats final"
python3 - "$HTTP_BODY" "$MOCK_LOG_FILE" "$EVENT_A_ID" "$DEL_A_ID" "$DEL_B_ID" <<'PY' || fail "final verification mismatch"
import json, sys
stats = json.loads(sys.argv[1])
log_file, ev_a, del_a, del_b = sys.argv[2:]
assert stats["deliveries"]["succeeded"] >= 2, stats
with open(log_file, encoding="utf-8") as fh:
    entries = [json.loads(line) for line in fh if line.strip()]
ok_entries = [e for e in entries if e["status"] == 200]
assert len(ok_entries) == 2, f"expected 2 healthy 200 deliveries, got {len(ok_entries)}"
by_del = {e["headers"].get("hookrelay-delivery-id"): e for e in ok_entries}
assert del_a in by_del and del_b in by_del, by_del
assert by_del[del_a]["headers"].get("webhook-id") == f"evt_{ev_a}"
assert by_del[del_a]["headers"].get("hookrelay-attempt") == "9"
assert by_del[del_b]["headers"].get("hookrelay-attempt") == "9"
PY

log "PASS: All Milestone 2 demo smoke checks succeeded!"
