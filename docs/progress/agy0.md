# AGY-0 Progress Log (Coordinator: Specs, Rules & Verification)

- Anti-Skills path: `/home/dutta/agent-skills/Anti-Skills`
- Anti-Skills commit SHA: `518d844842614ce6f033bceb02f78e29712a9b41`

---

## Task Z1: Milestone 5 Spec (`docs/MILESTONE_5.md`) & Rules Update (`AGENTS.md`)

- **Skills used:** `verification-before-completion`, `commit` (adapted to `AGENTS.md` main-only rule).
- **Assumptions:** `docs/MILESTONE_4.md` does not exist in `docs/` (`docs/` contains `PROJECT_SPEC.md`, `MILESTONE_3.md`, `BENCHMARKS.md`, `DEMO.md`, `DEMO_M3.md`, `DEMO_M4.md`); noted as absent during start check.
- **Files touched:**
  - `docs/MILESTONE_5.md` (created from human-provided spec with Spoolhook naming)
  - `AGENTS.md` (updated coordinator role, ownership list, Section 6 Milestone 5 scope + human-only release rule, and Section 2 push-verification rule per human RULE OVERRIDE)
  - `docs/progress/agy0.md` (created)
- **Verification:**
  - `grep -n '<<' docs/MILESTONE_5.md` -> no matches (exit 1)
  - `grep -c Spoolhook docs/MILESTONE_5.md` -> `3`

---

## Task Z2: Naming Decision Record (`docs/NAMING.md`) & Historical Banners

- **Skills used:** `architecture-decision-records`, `verification-before-completion`, `commit` (adapted to `AGENTS.md` main-only rule).
- **Assumptions:** `docs/MILESTONE_1.md`, `docs/MILESTONE_2.md`, and `docs/MILESTONE_4.md` do not exist in `docs/`, so the historical banner was added only to `docs/PROJECT_SPEC.md` and `docs/MILESTONE_3.md`.
- **Files touched:**
  - `docs/NAMING.md` (created naming decision record for Spoolhook + rejected candidates table + UNVERIFIED / human to-do + non-legal-advice disclaimer)
  - `docs/PROJECT_SPEC.md` (added historical banner on line 1)
  - `docs/MILESTONE_3.md` (added historical banner on line 1)
  - `docs/progress/agy0.md` (appended Task Z2 log)


---

## Task Z3: Phase 1 Verification of Milestone 4 (Fresh `origin/main` @ `d2d9c05`)

- **Anti-Skills path:** `/tmp/Anti-Skills` (outside repo)
- **Anti-Skills commit SHA:** `518d844842614ce6f033bceb02f78e29712a9b41`
- **Skills used:** `verification-before-completion`, `code-review-checklist`, `api-security-best-practices`
- **Assumptions:** `docs/MILESTONE_2.md` and `docs/MILESTONE_4.md` are absent from `docs/`, so M4 metrics/checks were verified against `backend/src/services/metrics.rs`, `backend/src/routes.rs`, `docs/DEMO_M4.md`, and `docs/BENCHMARKS.md`.

### Verification Summary Table

| ID | Description | Status | Evidence |
| --- | --- | --- | --- |
| A | Hygiene (branches, merges, secrets, skills, CONTRACT REQUEST, LICENSE) | PASS | `git branch -a` shows only `main`; `git log --merges --oneline` empty; no `.env`, private keys, or vendored Anti-Skills; `LICENSE` exists (1079B); unresolved `CONTRACT REQUEST`s in `docs/progress/agy1.md` for missing `docs/MILESTONE_4.md`. |
| B | Gates (backend 5x, tools, frontend, CI) | PASS | Backend runs 2–6 passed (`fmt`, `clippy`, 100 tests each); `tools/receiver` (10 tests) & `tools/bench` (5 tests) passed; frontend (`npm ci`, `lint`, `typecheck`, `vitest run` 16 files / 61 tests, `build`) passed; `gh run list` shows 5 green `CI` runs on `main`. Flaky test observed in Run 1: `circuit_breaker_transitions_holds_deliveries_probes_and_resets` (`Elapsed(())`). |
| C | Auth (401 parity, public routes, key redaction, `409 last_key`, debug logs) | PASS | No/malformed/unknown/revoked keys all returned `401` + `WWW-Authenticate: Bearer` + identical JSON body; `/healthz`, `/openapi.json`, `/docs/` returned `200`; `GET /v1/api-keys` omitted raw keys; revoking last key returned `409 last_key`; no auth-disable flags in `backend/`; `RUST_LOG=debug` log had 0 matches for raw keys, hashes, or `Authorization`. |
| D | Tenant Isolation (all `/v1/{id}` routes, lists, stats, bulk replay, SSE, idempotency, reverse) | PASS | All 8 `/v1/{id}` routes returned `404` cross-tenant (both A->B and B->A); B lists/filters/stats had 0 A records; B bulk replay returned `replayed=0` and A dead delivery stayed `dead`; B event never reached A's receiver; B SSE saw 0 A events while A SSE saw `ev_a_sse`; shared `Idempotency-Key` created 2 distinct events. |
| E | Rate limit & metrics (`RATE_LIMIT_PER_SEC=5`, Redis down fail-open, `/metrics`) | PASS | A hit `429` with `Retry-After: 1` and `RateLimit-Limit: 5`/`RateLimit-Remaining: 0` while B stayed `200`; with Redis stopped `GET /v1/me` returned `200`, `WARN` logged, `hookrelay_redis_errors_total 1` emitted; `/metrics` had 11 metrics, no `tenant_id`/`endpoint_id`/`url` labels, and 0 UUIDs. |
| F | OpenAPI (`/openapi.json`, `/docs/`, route coverage test) | PASS | `/openapi.json` valid with `bearer_auth`, `Idempotency-Key`, and `401`/`404`/`429`; `/docs/` returned `200`; `openapi_covers_all_routes_and_metrics_enforce_labels_and_optional_token` passed. |
| G | SSRF (`ALLOW_PRIVATE_TARGETS=false`, `SSRF_ALLOW_HOSTS`) | PASS | All 10 attack presets returned `allowed: false` when `ALLOW_PRIVATE_TARGETS=false`; `SSRF_ALLOW_HOSTS=localhost` allowed `localhost` while blocking `127.0.0.1` and `169.254.169.254`. |
| H | Containers (`--profile app`, `--profile observability`, `:3000`, `smoke_m4.sh`) | PASS | All 5 app containers healthy; backend `uid=10001(hookrelay)` with `ALLOW_PRIVATE_TARGETS=false`; no `:latest` tags; `:3000` `/healthz`, `/v1/me`, `/docs/` all `200` and `/v1/stream` emitted `: connected` + `: keepalive` within 20s; `http://receiver:9000/r/demo` delivered end-to-end (`count: 1`); `http://localhost:9000` & `169.254.169.254` gave `422`; Prometheus `hookrelay` target `up`; Grafana `database: ok`; `scripts/smoke_m4.sh` -> `SMOKE M4 PASS`. |
| I | Benchmark honesty (`docs/BENCHMARKS.md`, `tools/bench` chaos invariant) | PASS | `docs/BENCHMARKS.md` has hardware, versions, config, method, limitations, median-of-3, and no marketing language; `agy2.md:678` records all medians (though not every per-run row); small `tools/bench` run passed Phase 3 chaos invariant (`20/20` succeeded, `0` lost, `PASS`). |

### Failures and Risks
- **Flaky test:** `circuit_breaker_transitions_holds_deliveries_probes_and_resets` (`backend/tests/milestone3.rs:1568:6`) failed 1/6 runs with `Elapsed(())` waiting for natural half-open probe recovery, then passed 5 consecutive runs (Runs 2–6).
- **Missing historical spec:** `docs/MILESTONE_2.md` and `docs/MILESTONE_4.md` are absent from `docs/` (logged as `CONTRACT REQUEST` in `docs/progress/agy1.md`).

**Verdict:** `M4 VERIFIED`
