#!/usr/bin/env bash
set -euo pipefail

# HookRelay Milestone 3 end-to-end smoke test.
# Exercises:
#   - /healthz and /v1/stats
#   - Standard Webhooks signing over exact wire bytes
#   - Secret rotation overlap (3600s -> both verify) and immediate expiry (0s -> only new verifies)
#   - SSRF presets via POST /v1/ssrf/check + 422 registration rejection
#   - Circuit breaker trip (open/paused), held delivery (attempt_count=0), and half-open probe recovery

BASE_URL="${HOOKRELAY_URL:-http://127.0.0.1:8080}"
BASE_URL="${BASE_URL%/}"
SPAWN_BACKEND="${SMOKE_SPAWN_BACKEND:-false}"
CB_THRESHOLD="${SMOKE_CB_THRESHOLD:-}"
WAIT_TIMEOUT_SECS="${SMOKE_WAIT_TIMEOUT_SECS:-30}"

usage() {
  cat <<'EOF'
Usage: ./scripts/smoke_m3.sh [--spawn-backend]

Exercises the HookRelay Milestone 3 end-to-end flow:
  1. GET /healthz and GET /v1/stats
  2. POST /v1/endpoints -> verify Standard Webhooks HMAC-SHA256 v1 signature on exact body bytes
  3. POST /v1/endpoints/{id}/rotate-secret (overlap_secs=3600) -> verify both signatures present & valid
  4. POST /v1/endpoints/{id}/rotate-secret (overlap_secs=0) -> verify old secrets stop verifying
  5. POST /v1/ssrf/check across attack presets + POST /v1/endpoints 422 rejection on metadata IP
  6. Trip circuit breaker (100% 503), verify held delivery keeps attempt_count=0, then recover naturally
     via half-open probe and check POST /v1/endpoints/{id}/circuit/reset

Options:
  --spawn-backend   Build/run backend/target/debug/hookrelay on a free local port with
                    ALLOW_PRIVATE_TARGETS=true, CB_FAILURE_THRESHOLD=3, CB_OPEN_SECS=2,
                    CB_MAX_OPEN_SECS=8, RETRY_SCHEDULE_SECS=1,1,1, WORKER_POLL_MS=100
  -h, --help        Show this help text

Environment variables:
  HOOKRELAY_URL             Base URL of a running backend (default: http://127.0.0.1:8080)
  HOOKRELAY_API_KEY         Optional Bearer API key (auto-provisioned via admin CLI if unset)
  SMOKE_SPAWN_BACKEND       Set to true to behave like --spawn-backend
  SMOKE_CB_THRESHOLD        Failure count needed to trip the breaker (default: 3 with --spawn-backend, 5 otherwise)
  SMOKE_WAIT_TIMEOUT_SECS   Max seconds to wait for async worker transitions (default: 30)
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

if [[ -z "$CB_THRESHOLD" ]]; then
  if [[ "$SPAWN_BACKEND" == "true" ]]; then
    CB_THRESHOLD=3
  else
    CB_THRESHOLD=5
  fi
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
  printf '[smoke_m3] %s\n' "$*"
}

fail() {
  printf '[smoke_m3] FAIL: %s\n' "$*" >&2
  exit 1
}

HTTP_STATUS=""
HTTP_BODY=""

request() {
  local method="$1"
  local url="$2"
  local body="${3:-}"
  local resp_file="$TMP_DIR/response.json"
  local curl_exit=0

  local auth_args=()
  if [[ "$SKIP_AUTH" -eq 0 && -n "$API_KEY" && "$url" == "$BASE_URL/v1/"* ]]; then
    auth_args=(-H "Authorization: Bearer $API_KEY")
  fi

  if [[ -n "$body" ]]; then
    HTTP_STATUS="$(curl -sS -o "$resp_file" -w '%{http_code}' -X "$method" \
      -H 'content-type: application/json' \
      "${auth_args[@]}" \
      --data "$body" \
      "$url")" || curl_exit=$?
  else
    HTTP_STATUS="$(curl -sS -o "$resp_file" -w '%{http_code}' -X "$method" \
      "${auth_args[@]}" \
      "$url")" || curl_exit=$?
  fi

  if [[ "$curl_exit" -ne 0 ]]; then
    fail "$method $url failed (curl exit $curl_exit). Is HookRelay running at $BASE_URL?"
  fi

  HTTP_BODY="$(cat "$resp_file")"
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
  log "Starting ephemeral backend at $BASE_URL (CB_FAILURE_THRESHOLD=$CB_THRESHOLD, CB_OPEN_SECS=2, ALLOW_PRIVATE_TARGETS=true)"
  DATABASE_URL="$DATABASE_URL" \
  REDIS_URL="$REDIS_URL" \
  BIND_ADDR="$BIND_ADDR" \
  RUST_LOG="${RUST_LOG:-info,hookrelay=debug}" \
  ALLOW_PRIVATE_TARGETS=true \
  WORKER_ENABLED=true \
  WORKER_POLL_MS=100 \
  RETRY_SCHEDULE_SECS="1,1,1" \
  CB_FAILURE_THRESHOLD="$CB_THRESHOLD" \
  CB_OPEN_SECS=2 \
  CB_MAX_OPEN_SECS=8 \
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

# Start an ephemeral local mock webhook receiver recording raw bytes + headers.
MOCK_PORT_FILE="$TMP_DIR/mock.port"
MOCK_LOG_FILE="$TMP_DIR/mock_requests.jsonl"

python3 - "$MOCK_PORT_FILE" "$MOCK_LOG_FILE" <<'PY' &
import base64
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port_file = sys.argv[1]
log_file = sys.argv[2]
lock = threading.Lock()
config = {"failure_rate": 0.0, "fail_status": 503}

class Handler(BaseHTTPRequestHandler):
    def do_PUT(self):
        if self.path != "/r/m3/config":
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
        raw_bytes = self.rfile.read(length)
        with lock:
            should_fail = config["failure_rate"] >= 0.5
            status = config["fail_status"] if should_fail else 200
        entry = {
            "path": self.path,
            "status": status,
            "headers": {k.lower(): v for k, v in self.headers.items()},
            "raw_b64": base64.b64encode(raw_bytes).decode("ascii"),
        }
        with lock:
            with open(log_file, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry) + "\n")
        payload = b"chaos-fail" if status >= 400 else b"m3-ok"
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
[[ -s "$MOCK_PORT_FILE" ]] || fail "mock receiver failed to start"
MOCK_PORT="$(cat "$MOCK_PORT_FILE")"
MOCK_URL="http://127.0.0.1:${MOCK_PORT}/r/m3"
log "Ephemeral receiver listening at $MOCK_URL"

RUN_ID="$(python3 -c 'import uuid; print(uuid.uuid4())')"
if [[ -z "$API_KEY" ]]; then
  DATABASE_URL="${DATABASE_URL:-postgres://hookrelay:hookrelay@localhost:5432/hookrelay}"
  ADMIN_OUT=""
  if [[ -x "$REPO_ROOT/backend/target/debug/hookrelay" ]]; then
    ADMIN_OUT="$(DATABASE_URL="$DATABASE_URL" "$REPO_ROOT/backend/target/debug/hookrelay" admin create-tenant --name "smoke-m3-${RUN_ID}")"
  elif [[ -x "$REPO_ROOT/backend/target/release/hookrelay" ]]; then
    ADMIN_OUT="$(DATABASE_URL="$DATABASE_URL" "$REPO_ROOT/backend/target/release/hookrelay" admin create-tenant --name "smoke-m3-${RUN_ID}")"
  elif command -v cargo >/dev/null 2>&1 && [[ -f "$REPO_ROOT/backend/Cargo.toml" ]]; then
    ADMIN_OUT="$(cd "$REPO_ROOT/backend" && DATABASE_URL="$DATABASE_URL" cargo run --quiet -- admin create-tenant --name "smoke-m3-${RUN_ID}")"
  else
    fail "HOOKRELAY_API_KEY is not set and no hookrelay admin binary is available to provision a tenant"
  fi
  API_KEY="$(printf '%s\n' "$ADMIN_OUT" | awk -F= '/^api_key=/{print $2}')"
  [[ -n "$API_KEY" ]] || fail "failed to provision API key via admin create-tenant"
fi

# 1. Health, auth, & stats
log "1. Checking GET /healthz, bearer auth, and GET /v1/stats"
request GET "$BASE_URL/healthz"
assert_status 200 "GET /healthz"
python3 - "$HTTP_BODY" <<'PY'
import json, sys
body = json.loads(sys.argv[1])
assert body == {"status": "ok", "redis": "up"}, f"unexpected healthz: {body}"
PY

SKIP_AUTH=1 request GET "$BASE_URL/v1/me"
assert_status 401 "unauthenticated GET /v1/me"
SKIP_AUTH=0
request GET "$BASE_URL/v1/me"
assert_status 200 "authenticated GET /v1/me"

request GET "$BASE_URL/v1/stats"
assert_status 200 "GET /v1/stats"

# 2. Register endpoint and verify Standard Webhooks signing
log "2. Registering endpoint and verifying initial Standard Webhooks v1 signature"
request POST "$BASE_URL/v1/endpoints" "{\"url\":\"$MOCK_URL\",\"description\":\"m3-smoke\",\"event_types\":[\"m3.smoke\"]}"
assert_status 201 "POST /v1/endpoints"
EP_ID="$(python3 -c 'import json, sys; print(json.loads(sys.argv[1])["id"])' "$HTTP_BODY")"
SECRET_1="$(python3 -c 'import json, sys; s=json.loads(sys.argv[1])["secret"]; assert s.startswith("whsec_"); print(s)' "$HTTP_BODY")"

wait_delivery_state() {
  local del_id="$1"
  local target_state="$2"
  local deadline=$((SECONDS + WAIT_TIMEOUT_SECS))
  while (( SECONDS < deadline )); do
    request GET "$BASE_URL/v1/deliveries/$del_id"
    assert_status 200 "poll GET /v1/deliveries/$del_id"
    local st
    st="$(python3 -c 'import json, sys; print(json.loads(sys.argv[1])["state"])' "$HTTP_BODY")"
    if [[ "$st" == "$target_state" ]]; then
      return 0
    fi
    sleep 0.1
  done
  fail "delivery $del_id did not reach '$target_state' within ${WAIT_TIMEOUT_SECS}s (last: $HTTP_BODY)"
}

request POST "$BASE_URL/v1/events" '{"type":"m3.smoke","data":{"step":"initial"}}'
assert_status 202 "POST /v1/events (initial)"
DEL_1="$(python3 -c 'import json, sys; print(json.loads(sys.argv[1])["deliveries"][0]["id"])' "$HTTP_BODY")"
wait_delivery_state "$DEL_1" "succeeded"

python3 - "$MOCK_LOG_FILE" "$SECRET_1" <<'PY'
import base64, hashlib, hmac, json, sys
log_file, secret = sys.argv[1], sys.argv[2]
with open(log_file, "r", encoding="utf-8") as fh:
    entries = [json.loads(line) for line in fh if line.strip()]
assert len(entries) == 1, f"expected 1 request, got {len(entries)}"
entry = entries[0]
hdrs = entry["headers"]
raw = base64.b64decode(entry["raw_b64"])
key = base64.b64decode(secret.removeprefix("whsec_"))
signed = f"{hdrs['webhook-id']}.{hdrs['webhook-timestamp']}.".encode("utf-8") + raw
expected = "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode("ascii")
assert hdrs["webhook-signature"] == expected, f"sig mismatch: {hdrs['webhook-signature']} != {expected}"
PY
log "   Initial v1 signature verified over exact wire bytes."

# 3. Rotate secret with 3600s overlap -> both signatures verify
log "3. Rotating secret with overlap_secs=3600 and verifying dual signatures"
request POST "$BASE_URL/v1/endpoints/$EP_ID/rotate-secret" '{"overlap_secs":3600}'
assert_status 200 "POST /v1/endpoints/{id}/rotate-secret (overlap=3600)"
SECRET_2="$(python3 -c 'import json, sys; s=json.loads(sys.argv[1])["secret"]; assert s.startswith("whsec_"); print(s)' "$HTTP_BODY")"
[[ "$SECRET_1" != "$SECRET_2" ]] || fail "rotated secret matched old secret"

request GET "$BASE_URL/v1/endpoints/$EP_ID"
assert_status 200 "GET /v1/endpoints/{id}"
python3 - "$HTTP_BODY" <<'PY'
import json, sys
ep = json.loads(sys.argv[1])
assert "secret" not in ep, f"secret leaked in GET /v1/endpoints/{{id}}: {ep}"
PY

request POST "$BASE_URL/v1/events" '{"type":"m3.smoke","data":{"step":"overlap"}}'
assert_status 202 "POST /v1/events (overlap)"
DEL_2="$(python3 -c 'import json, sys; print(json.loads(sys.argv[1])["deliveries"][0]["id"])' "$HTTP_BODY")"
wait_delivery_state "$DEL_2" "succeeded"

python3 - "$MOCK_LOG_FILE" "$SECRET_1" "$SECRET_2" <<'PY'
import base64, hashlib, hmac, json, sys
log_file, s1, s2 = sys.argv[1], sys.argv[2], sys.argv[3]
with open(log_file, "r", encoding="utf-8") as fh:
    entries = [json.loads(line) for line in fh if line.strip()]
entry = entries[-1]
hdrs = entry["headers"]
raw = base64.b64decode(entry["raw_b64"])
tokens = hdrs["webhook-signature"].split()
assert len(tokens) == 2, f"expected 2 signatures during overlap, got {tokens}"
for s in (s1, s2):
    key = base64.b64decode(s.removeprefix("whsec_"))
    signed = f"{hdrs['webhook-id']}.{hdrs['webhook-timestamp']}.".encode("utf-8") + raw
    expected = "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode("ascii")
    assert expected in tokens, f"missing signature for {s[:10]}... in {tokens}"
PY
log "   Both secret_1 and secret_2 signatures verified during overlap."

# 4. Rotate with overlap_secs=0 -> only new secret verifies
log "4. Rotating secret with overlap_secs=0 and verifying prior secrets expire"
request POST "$BASE_URL/v1/endpoints/$EP_ID/rotate-secret" '{"overlap_secs":0}'
assert_status 200 "POST /v1/endpoints/{id}/rotate-secret (overlap=0)"
SECRET_3="$(python3 -c 'import json, sys; s=json.loads(sys.argv[1])["secret"]; assert s.startswith("whsec_"); print(s)' "$HTTP_BODY")"

request POST "$BASE_URL/v1/events" '{"type":"m3.smoke","data":{"step":"zero-overlap"}}'
assert_status 202 "POST /v1/events (zero-overlap)"
DEL_3="$(python3 -c 'import json, sys; print(json.loads(sys.argv[1])["deliveries"][0]["id"])' "$HTTP_BODY")"
wait_delivery_state "$DEL_3" "succeeded"

python3 - "$MOCK_LOG_FILE" "$SECRET_1" "$SECRET_2" "$SECRET_3" <<'PY'
import base64, hashlib, hmac, json, sys
log_file, s1, s2, s3 = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
with open(log_file, "r", encoding="utf-8") as fh:
    entries = [json.loads(line) for line in fh if line.strip()]
entry = entries[-1]
hdrs = entry["headers"]
raw = base64.b64decode(entry["raw_b64"])
tokens = hdrs["webhook-signature"].split()
assert len(tokens) == 1, f"expected 1 signature after overlap=0, got {tokens}"
def sign_for(sec):
    key = base64.b64decode(sec.removeprefix("whsec_"))
    signed = f"{hdrs['webhook-id']}.{hdrs['webhook-timestamp']}.".encode("utf-8") + raw
    return "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode("ascii")
assert tokens[0] == sign_for(s3)
assert tokens[0] != sign_for(s1)
assert tokens[0] != sign_for(s2)
PY
log "   Zero-overlap rotation emitted only secret_3 signature."

# 5. SSRF presets via POST /v1/ssrf/check and 422 registration rejection
log "5. Verifying SSRF presets via POST /v1/ssrf/check and 422 registration check"
PRESETS=(
  "http://169.254.169.254/latest/meta-data|cloud_metadata"
  "http://[fe80::1]/hook|link_local"
  "http://100.64.0.1/hook|cgnat"
  "http://[::ffff:127.0.0.1]/hook|ipv6_embedded_v4"
  "http://user:pass@example.com/hook|credentials"
  "ftp://example.com/hook|bad_scheme"
)
for pair in "${PRESETS[@]}"; do
  preset_url="${pair%%|*}"
  expected_cat="${pair##*|}"
  request POST "$BASE_URL/v1/ssrf/check" "{\"url\":\"$preset_url\"}"
  assert_status 200 "POST /v1/ssrf/check ($preset_url)"
  python3 - "$HTTP_BODY" "$expected_cat" "$preset_url" <<'PY'
import json, sys
body = json.loads(sys.argv[1])
expected_cat, url = sys.argv[2], sys.argv[3]
assert body["allowed"] is False, f"expected blocked for {url}: {body}"
assert body["category"] == expected_cat, f"expected {expected_cat} for {url}, got {body}"
PY
done

request POST "$BASE_URL/v1/endpoints" '{"url":"http://169.254.169.254/latest/meta-data"}'
assert_status 422 "POST /v1/endpoints metadata rejection"
python3 - "$HTTP_BODY" <<'PY'
import json, sys
err = json.loads(sys.argv[1])["error"]
assert err["code"] == "validation_error", err
assert err["details"][0]["field"] == "url", err
PY
log "   SSRF dry-run presets and 422 registration guard passed."

# 6. Trip circuit breaker, verify held delivery keeps attempt_count=0, then recover naturally
log "6. Tripping circuit breaker (threshold=$CB_THRESHOLD), verifying held delivery, and recovering"
request PUT "http://127.0.0.1:${MOCK_PORT}/r/m3/config" '{"failure_rate":1.0,"fail_status":503}'
assert_status 200 "PUT /r/m3/config (fail)"

for i in $(seq 1 "$CB_THRESHOLD"); do
  request POST "$BASE_URL/v1/events" "{\"type\":\"m3.smoke\",\"data\":{\"trip\":$i}}"
  assert_status 202 "POST /v1/events (trip $i)"
done

OPENED=0
deadline=$((SECONDS + WAIT_TIMEOUT_SECS))
while (( SECONDS < deadline )); do
  request GET "$BASE_URL/v1/endpoints/$EP_ID"
  assert_status 200 "poll circuit open"
  CB_STATE="$(python3 -c 'import json, sys; print(json.loads(sys.argv[1])["circuit"]["state"])' "$HTTP_BODY")"
  if [[ "$CB_STATE" == "open" ]]; then
    OPENED=1
    break
  fi
  sleep 0.1
done
[[ "$OPENED" -eq 1 ]] || fail "circuit did not open within ${WAIT_TIMEOUT_SECS}s (last: $HTTP_BODY)"

python3 - "$HTTP_BODY" <<'PY'
import json, sys
ep = json.loads(sys.argv[1])
assert ep["status"] == "paused", ep
assert ep["circuit"]["open_until"] is not None, ep
PY

# Send held event while open -> attempt_count remains 0
request POST "$BASE_URL/v1/events" '{"type":"m3.smoke","data":{"held":true}}'
assert_status 202 "POST /v1/events (held)"
HELD_DEL="$(python3 -c 'import json, sys; print(json.loads(sys.argv[1])["deliveries"][0]["id"])' "$HTTP_BODY")"
sleep 0.4
request GET "$BASE_URL/v1/deliveries/$HELD_DEL"
assert_status 200 "GET held delivery"
python3 - "$HTTP_BODY" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d["state"] == "pending", f"expected pending while circuit open: {d}"
assert d["attempt_count"] == 0, f"expected attempt_count=0 while open: {d}"
PY

# Flip receiver healthy and wait for natural half-open probe recovery
request PUT "http://127.0.0.1:${MOCK_PORT}/r/m3/config" '{"failure_rate":0.0}'
assert_status 200 "PUT /r/m3/config (healthy)"

wait_delivery_state "$HELD_DEL" "succeeded"

RECOVERED=0
deadline=$((SECONDS + WAIT_TIMEOUT_SECS))
while (( SECONDS < deadline )); do
  request GET "$BASE_URL/v1/endpoints/$EP_ID"
  assert_status 200 "GET endpoint after recovery"
  if python3 -c 'import json, sys; e=json.loads(sys.argv[1]); sys.exit(0 if e["status"]=="active" and e["circuit"]["state"]=="closed" and e["circuit"]["consecutive_failures"]==0 else 1)' "$HTTP_BODY"; then
    RECOVERED=1
    break
  fi
  sleep 0.1
done
[[ "$RECOVERED" -eq 1 ]] || fail "endpoint circuit did not return to closed/active: $HTTP_BODY"

# Verify circuit reset endpoint (404 unknown, 200 known)
request POST "$BASE_URL/v1/endpoints/00000000-0000-0000-0000-000000000000/circuit/reset"
assert_status 404 "POST /v1/endpoints/{missing}/circuit/reset"

request POST "$BASE_URL/v1/endpoints/$EP_ID/circuit/reset"
assert_status 200 "POST /v1/endpoints/{id}/circuit/reset"

log "PASS: All Milestone 3 smoke checks succeeded!"
