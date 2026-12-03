# HookRelay Test Receiver

A standalone local webhook test receiver listening on `:9000` (override with `RECEIVER_BIND_ADDR`).
Prints every incoming request to stdout and keeps the last 50 requests in memory for inspection.

## Run

```bash
cd tools/receiver
cargo run
```

## Routes

- `ANY /ok` — Always returns `200 OK`.
- `ANY /status/{code}` — Returns the requested HTTP status code (`100..=599`).
- `ANY /slow/{ms}` — Delays for `{ms}` milliseconds (up to `120000`) then returns `200 OK`.
- `ANY /flaky?p=0.5` — Randomly returns `500` with probability `p` (default `0.5`), otherwise `200 OK`.
- `GET /received` — Returns JSON with the last 50 recorded requests (newest first), including headers and body.

## Quick `curl` Examples

```bash
curl -i -X POST http://localhost:9000/ok -H 'content-type: application/json' -d '{"type":"order.created"}'
curl -i -X POST http://localhost:9000/status/503
curl -i -X POST http://localhost:9000/slow/250
curl -i -X POST 'http://localhost:9000/flaky?p=0.5'
curl -s http://localhost:9000/received | jq .
```
