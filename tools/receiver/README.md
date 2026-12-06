# HookRelay Test Receiver

A standalone local webhook test receiver listening on `:9000` (override with `RECEIVER_BIND_ADDR`), with permissive CORS enabled for all origins.
Prints every incoming request to stdout and keeps the last 50 requests in memory for inspection.

## Run

```bash
cd tools/receiver
cargo run
```

## Milestone 1 Routes

- `ANY /ok` — Always returns `200 OK`.
- `ANY /status/{code}` — Returns the requested HTTP status code (`100..=599`).
- `ANY /slow/{ms}` — Delays for `{ms}` milliseconds (up to `120000`) then returns `200 OK`.
- `ANY /flaky?p=0.5` — Randomly returns `500` with probability `p` (default `0.5`), otherwise `200 OK`.
- `GET /received` — Returns JSON with the last 50 recorded requests (newest first), including headers and body.

## Named Chaos & Signature-Verifying Receivers (Milestones 2–3)

- `ANY /r/{name}` — Behaves according to `{name}`'s current runtime config, verifies `webhook-signature` (Standard Webhooks HMAC-SHA256, 300s tolerance, space-separated multi-signature support) when `signing_secret` is configured, returns `401 Unauthorized` on verification failure when `reject_invalid` is `true`, and records `{received_at, headers, body, responded_with, signature_valid}` (last 50, newest first).
- `GET /r/{name}/config` — Returns `{"failure_rate":0.0,"fail_status":500,"latency_ms":0,"signing_secret":null,"reject_invalid":false}`.
- `PUT /r/{name}/config` — Updates `{name}`'s config (`failure_rate` `0..1`, `fail_status` `100..599`, `latency_ms` `0..30000`, optional `signing_secret` `"whsec_..." | null`, optional `reject_invalid` `bool`).
- `GET /r/{name}/received` — Returns `{"count":n,"data":[{received_at,headers,body,responded_with,signature_valid}]}` for `{name}`.
- `DELETE /r/{name}/received` — Clears recorded requests for `{name}`.

## Quick `curl` Examples

```bash
curl -i -X POST http://localhost:9000/ok -H 'content-type: application/json' -d '{"type":"order.created"}'
curl -i -X PUT http://localhost:9000/r/demo/config -H 'content-type: application/json' \
  -d '{"failure_rate":1.0,"fail_status":503,"latency_ms":0}'
curl -s http://localhost:9000/r/demo/received | jq .
curl -i -X DELETE http://localhost:9000/r/demo/received
```
