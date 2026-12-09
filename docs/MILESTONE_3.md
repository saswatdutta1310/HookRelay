> Historical document, written when the project was called HookRelay. The project is now Spoolhook; names for headers, key prefix, metrics and images are superseded by docs/MILESTONE_5.md section 1.

# HookRelay: Milestone 3 Spec (secure and resilient delivery)

Overrides earlier specs where they conflict. Both agents build in parallel; never wait.

## Goal
Standard Webhooks signing with secret rotation, an SSRF guard with DNS pinning, per-endpoint
circuit breakers, a live Server-Sent Events stream, and the UI to demonstrate all of it.

## 1. Signing (Standard Webhooks)
Read the spec first: https://raw.githubusercontent.com/standard-webhooks/standard-webhooks/main/spec/standard-webhooks.md
and follow it. Key points:
- Secret "whsec_<base64>"; the HMAC key is the base64-DECODED part after the prefix.
- Signed content = "{webhook-id}.{webhook-timestamp}.{raw body}" using the EXACT bytes sent
  (serialize the body once, sign and send the same bytes).
- Header: webhook-signature: "v1,<base64 hmac-sha256>"; several signatures space-separated
  (one per non-expired secret).
- EVERY attempt gets a fresh webhook-timestamp and signature; webhook-id stays stable.
- Rotation: POST /v1/endpoints/{id}/rotate-secret {"overlap_secs": 86400 (default, 0..604800)}
  creates a new secret, sets expires_at = now()+overlap on the previous active secret(s),
  returns {"secret":"whsec_..."} ONCE. Sign with every secret where expires_at is null or
  in the future. Secrets are never logged or returned again.
- Add a Rust verify helper (constant-time compare, 300s tolerance) used by tests.
- Cross-check against the official standardwebhooks library (Node or Python) in a script
  under scripts/ (documented, not part of cargo test).

## 2. SSRF guard (services/ssrf.rs)
Applied at registration AND at send time (every attempt), using ONE shared policy.
Policy config: SSRF_ALLOWED_PORTS (80,443), ALLOW_PRIVATE_TARGETS (code default false),
SSRF_REQUIRE_HTTPS (false). .env.example sets ALLOW_PRIVATE_TARGETS=true for local dev.
ALLOW_PRIVATE_TARGETS permits loopback and private (RFC1918, IPv6 ULA) targets and relaxes
the port allowlist, but NEVER permits link-local or cloud metadata (169.254.0.0/16, fe80::/10),
and pinning stays ON (a dev allowlist must not disable rebinding protection).
Forbidden: 0.0.0.0/8, 10/8, 100.64/10 (CGNAT), 127/8, 169.254/16 (incl. 169.254.169.254),
172.16/12, 192.0.0.0/24, 192.168/16, 198.18/15, 224/4, 240/4, 255.255.255.255, ::/128, ::1,
fc00::/7, fe80::/10, ff00::/8, and IPv6 forms that embed IPv4: IPv4-mapped ::ffff:0:0/96,
NAT64 64:ff9b::/96, 6to4 2002::/16, Teredo 2001::/32 (embedded IPv4 is extracted and
checked, or the whole range is blocked). Parse with std::net::IpAddr / the url crate, never
string prefixes. Alternate IPv4 notations (decimal 2130706433, octal, hex) must normalize
through the URL parser and be blocked; add tests proving it.
Registration (POST /v1/endpoints): scheme http/https, no credentials, allowed port, resolve
A and AAAA, reject if ANY resolved address is forbidden, reject unresolvable hosts. Failure
is 422 validation_error with details [{"field":"url","message":"..."}].
Send time: use a custom reqwest DNS resolver (reqwest::dns::Resolve via
ClientBuilder::dns_resolver; confirm the API in current docs) that resolves, filters and
returns ONLY allowed addresses, so the connection can only reach a validated IP (resolve once,
pin: no separate check-then-fetch). reqwest does not call the resolver for IP-literal hosts,
so check literals explicitly before sending. Redirects stay disabled.
A blocked attempt: new terminal delivery state "blocked", error_class "blocked", NOT retried,
attempt recorded with error_detail explaining why. Blocked deliveries are not replayable
(replay returns 409 invalid_state).
Dry-run API: POST /v1/ssrf/check {"url":"..."} ->
  {"url","allowed":bool,"allow_private_targets":bool,"host":string|null,
   "resolved":[{"ip","allowed":bool,"category"}],"reason":string|null}
categories: loopback, private, link_local, cloud_metadata, cgnat, unspecified, multicast,
reserved, ipv6_ula, ipv6_embedded_v4, bad_scheme, bad_port, credentials, unresolvable.
It only does DNS lookups, never connects.

## 3. Circuit breaker (state in Postgres, durable and flush-proof)
Endpoint columns: circuit_state (closed|open|half_open), consecutive_failures,
circuit_opened_at, circuit_open_until, circuit_probe_in_flight, circuit_open_count.
Config: CB_FAILURE_THRESHOLD (5), CB_OPEN_SECS (60), CB_MAX_OPEN_SECS (900).
- closed -> open after CB_FAILURE_THRESHOLD consecutive failed attempts (blocked attempts
  do not count). Any success resets the counter. Counter updates are atomic SQL.
- open for CB_OPEN_SECS, doubling on each re-open up to CB_MAX_OPEN_SECS.
- After open_until passes: half_open allows exactly ONE probe delivery, claimed via an atomic
  UPDATE on the endpoint row. Probe success -> closed; probe failure -> open (doubled).
- While open (or half_open with the probe taken) the worker does NOT claim that endpoint's
  deliveries; they stay pending/retrying, attempt_count is NOT consumed, nothing is dropped.
- Endpoint.status mirrors it: closed=active, half_open=degraded, open=paused.
- POST /v1/endpoints/{id}/circuit/reset -> closes it immediately (200 Endpoint).
- Endpoint adds "circuit":{"state","consecutive_failures","open_until":string|null}.
- 410 Gone handling is deferred to M4.

## 4. Live stream (SSE)
GET /v1/stream (text/event-stream), optional ?endpoint_id=. Events (JSON data):
  delivery.updated {delivery: Delivery}, attempt.created {delivery_id, attempt: Attempt},
  endpoint.circuit {endpoint_id, circuit}, event.created {event: Event}, resync {}.
Keepalive comment every 15s. In-process tokio broadcast channel; a lagging client gets
"resync" so it refetches. SSE_MAX_CLIENTS (100). Multi-instance fan-out via Redis pub/sub is
an M4 backlog item.

## 5. API and schema changes
Delivery.state adds "blocked"; stats and delivery_counts add "blocked".
Attempt adds "error_detail": string|null. error_class adds "blocked".
Migration 0006 (new file only): delivery_attempts.error_detail, endpoint circuit columns,
deliveries state CHECK adds nothing new (blocked already allowed).
Outgoing requests now include webhook-signature.

## 6. Test receiver additions (tools/receiver)
PUT /r/{name}/config accepts optional "signing_secret":"whsec_..."|null and
"reject_invalid":bool. When a secret is set, the receiver verifies webhook-signature
(300s tolerance, supports multiple signatures) and records "signature_valid":true|false|null
per received request; reject_invalid returns 401 on failure.

## 7. Console additions
- Endpoint detail: circuit badge with live countdown, Reset button, Rotate-secret dialog
  (overlap input, new secret shown once), copy-verify-snippet for Node, Python, Go (check the
  standardwebhooks libraries' current READMEs for the exact code).
- Verify playground: fully client-side (Web Crypto). Inputs: secret, webhook-id,
  webhook-timestamp, webhook-signature, raw body. Outputs a verdict and the precise reason:
  malformed header, bad secret encoding, timestamp outside tolerance, body altered
  (whitespace/encoding), wrong secret.
- Attack lab: URL input with one-click presets (localhost, 127.0.0.1, 169.254.169.254,
  http://2130706433, [::1], [::ffff:127.0.0.1], 10.0.0.1, 100.64.0.1, user:pass@host, port 22);
  calls POST /v1/ssrf/check; shows per-IP verdicts with plain-language explanations and a
  "try to register anyway" button that shows the 422.
- Live updates via EventSource with polling fallback and a "Live" indicator; toasts when a
  circuit opens or closes; timeline and tables show "blocked" and "held: circuit open".

## Definition of Done (M3)
Demo: register an endpoint pointing at a receiver with a signing secret and see
signature_valid=true; rotate the secret and see both signatures verify during overlap;
failure_rate=1 trips the circuit (live in the UI), held deliveries are not lost, recovery
via the half-open probe; the Attack lab blocks every preset; a registered hostname that
re-resolves to 127.0.0.1 is blocked at send time (rebinding test). Proven by tests: the
IP-classification table (40+ cases including every range and encoding above), rebinding,
signature test vectors, breaker transitions, no attempt consumed while open, SSE delivery
and resync. All gates pass in CI.
