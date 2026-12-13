# AGY-2 (Frontend & Tooling) Progress Log

## Anti-Skills Reference
- Repo: `https://github.com/saswatdutta1310/Anti-Skills.git`
- Local Clone (outside project): `/home/dutta/agent-skills/Anti-Skills`
- Commit SHA: `518d844842614ce6f033bceb02f78e29712a9b41`

## Step 1 & Step 2: Bootstrap, Skills Alignment, and M1 Scope
- **Status**: Completed
- **Skills used**: `concise-planning`, `verification-before-completion`
- **Summary**: Read `AGENTS.md`, `docs/PROJECT_SPEC.md`, `/home/dutta/agent-skills/Anti-Skills/README.md`, and `/home/dutta/agent-skills/Anti-Skills/data/skills_index.json`. Recorded Anti-Skills SHA and identified applicable frontend and tooling skills (`frontend-design`, `react-best-practices`, `react-ui-patterns`, `tailwind-patterns`, `tailwind-design-system`, `typescript-expert`, `github-actions`, `concise-planning`, `lint-and-validate`, `systematic-debugging`, `verification-before-completion`). Waiting for Task B1.

## Task B1: Frontend Scaffold, API Contract + Zod Validation, In-Memory Mock, and Three-Panel App Shell
- **Status**: Completed
- **Skills used**: `concise-planning`, `frontend-design`, `tailwind-patterns`, `react-ui-patterns`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added (`frontend/package.json`)**:
  - `react` (`^19.3.1`) / `react-dom` (`^19.3.1`): Required M1 UI runtime.
  - `lucide-react` (`^1.86.0`): Spec-mandated icon set for console navigation and status cues.
  - `zod` (`^4.6.7`): Runtime response validation against `docs/PROJECT_SPEC.md` in development to surface contract drift immediately.
  - `vite` (`^8.4.1`) / `@vitejs/plugin-react` (`^6.3.1`): Fast React + TS dev server with `/v1` and `/healthz` proxy to `:8080`.
  - `tailwindcss` (`^4.3.5`) / `@tailwindcss/vite` (`^4.3.5`): Tailwind CSS v4 with CSS-first `@import "tailwindcss"` and no `tailwind.config.js`.
  - `typescript` (`^6.0.3`) / `@types/react` (`^19.3.3`) / `@types/react-dom` (`^19.3.0`): Strict TypeScript checking via `tsc --noEmit`.
  - `eslint` (`^10.16.0`) / `@eslint/js` (`^10.0.1`) / `typescript-eslint` (`^8.74.0`) / `eslint-plugin-react-hooks` (`^7.1.1`) / `eslint-plugin-react-refresh` (`^0.5.8`) / `globals` (`^17.15.0`): Lint gate for React 19 hooks and TypeScript hygiene.
- **Assumptions**:
  - `VITE_USE_MOCK` defaults to enabled (`import.meta.env.VITE_USE_MOCK !== 'false'`) so `npm run dev` runs against the in-memory mock until explicitly disabled (`VITE_USE_MOCK=false`) to talk to AGY-1 on `:8080`.
  - Tailwind v4 default `dark:` strategy (`prefers-color-scheme`) paired with CSS custom properties under `@media (prefers-color-scheme: dark)` handles automatic light/dark theming without a manual toggle in M1.
- **Quality gates**:
  - `npm run lint` -> passed (0 errors, 0 warnings)
  - `npm run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm run build` -> passed (`vite build` exit 0)
  - Vite dev + mock contract smoke check -> HTTP 200 on `/`, `USE_MOCK=true`, `/healthz` OK, endpoint secret returned once, fan-out + failure classes + cursor pagination + attempts verified under Zod validation.

## Task B2: Register-Endpoint Form, Validation, One-Time Secret Card, and Endpoint List
- **Status**: Completed
- **Skills used**: `concise-planning`, `frontend-design`, `react-ui-patterns`, `tailwind-patterns`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Added shared spec validation in `frontend/src/api/validation.ts` (`url` http/https `<= 2048` chars with no `user:pass@`, `description <= 500`, `event_types` regex `^[a-zA-Z0-9._-]{1,100}$`, `timeout_ms` `1000..30000`) and reused it in `mock.ts`.
  - Built keyboard-accessible `RegisterEndpointForm.tsx` (URL focus on mount, `Escape` to cancel, Enter/comma chip input for event types, inline field errors + `ApiHttpError.details` mapping, loading disable state) and `OneTimeSecretCard.tsx` (one-time `whsec_` display, clipboard copy + `aria-live` feedback, explicit "not shown again" warning, dismiss clears ephemeral state).
  - Updated endpoint list in `CenterStreamPanel.tsx` to render `EndpointStatusBadge`, timeout, and created timestamp (`<time>`), plus `Register Endpoint` CTAs and global `:focus-visible` styling in `index.css`.
- **Assumptions**:
  - Hosted the registration form and one-time secret reveal in the right inspector panel (`InspectorTarget` kind `'register-endpoint'`) so users keep the endpoint list visible without a blocking modal overlay.
- **Quality gates**:
  - `npm run lint` -> passed (0 errors, 0 warnings)
  - `npm run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm run build` -> passed (`vite build` exit 0)
  - Spec validation & mock smoke check -> rejected embedded creds, bad protocol/timeout, invalid event_type/description; `createEndpoint` returned `whsec_` secret once while `getEndpoint` excluded it.

## Task B3: Event Composer, Live JSON Editor + Prettify, Samples, and Delivery Results
- **Status**: Completed
- **Skills used**: `concise-planning`, `frontend-design`, `react-ui-patterns`, `tailwind-patterns`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Extended `frontend/src/api/validation.ts` with `validateEventTypeValue`, `validateEventDataObject`, and `parseEventJsonText` (`<= 256 KB` plain JSON object validation) and reused them in `mock.ts`.
  - Built `SendEventForm.tsx` with event type input + suggestions (`order.created`, `user.signed_up`, `invoice.paid`), sample-payload loader buttons, live JSON validation + byte counter, `Prettify` button, `Send Event` action blocking invalid JSON/types with clear messages, and post-send delivery cards showing `endpoint_url`, `state`, `http_status`, `duration_ms`, and `ERROR_CLASS_EXPLANATIONS`.
  - Wired `Send Event` CTAs and live state updates in `LeftNavPanel.tsx`, `CenterStreamPanel.tsx`, `RightInspectorPanel.tsx`, and `App.tsx`.
- **Assumptions**:
  - Clicking a sample-payload button populates both the sample JSON object and its matching event type (`order.created`, `user.signed_up`, or `invoice.paid`) for one-click testing, while keeping the type input editable.
- **Quality gates**:
  - `npm run lint` -> passed (0 errors, 0 warnings)
  - `npm run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm run build` -> passed (`vite build` exit 0)
  - Mock event dispatch & validation smoke check -> blocked invalid JSON and non-object JSON with clear messages; dispatched `order.created` to 4 active endpoints showing `succeeded`/`failed`, HTTP codes, durations, and spec failure explanations.

## Task B4: Deliveries Table, Filters, Refresh/Auto-Refresh, Cursor Pagination, Attempt Detail Drawer, and Events List
- **Status**: Completed
- **Skills used**: `concise-planning`, `frontend-design`, `react-patterns`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Built `frontend/src/components/DeliveriesTableView.tsx` as a semantic data `<table>` with inline filters for `state` (`all`/`succeeded`/`failed`), `endpoint` (`<select>` synced with left nav), and `event` (`<select>` + clear all filters), plus `"Load more"` cursor pagination (`limit: 20`).
  - Built `frontend/src/components/EventsListView.tsx` showing event types, `delivery_counts` (`succeeded` / `failed`), payload previews, timestamps, `"Filter (n)"` jump-to-deliveries action, and `"Load more"` cursor pagination.
  - Upgraded `frontend/src/components/RightInspectorPanel.tsx` into a responsive detail drawer (slide-over overlay with backdrop + `Escape` / close button on `<lg`, docked right drawer with close button on `lg+`) listing every attempt's `attempt_no`, HTTP `http_status`, `duration_ms`, `error_class` paired with `ERROR_CLASS_EXPLANATIONS`, and `response_snippet` in a monospace `<pre>` block.
  - Added manual refresh + optional `Auto 5s` background auto-refresh toggle (`setInterval` with overlap guard) and shared `frontend/src/utils/format.ts` in `App.tsx` and `CenterStreamPanel.tsx`.
  - Expanded `frontend/src/api/mock.ts` with 23 deliveries across 8 events covering all spec `error_class` values so `"Load more"` cursor pagination is immediately exercisable against the mock.
- **Assumptions**:
  - Set `PAGE_LIMIT = 20` (within spec range `1..200`, default `50`) so cursor pagination (`next_cursor` + `"Load more"`) is immediately visible and verifiable against the 23 seeded mock deliveries.
  - Background auto-refresh defaults to off (`Auto off`) and polls every 5 seconds when enabled without triggering the initial loading skeleton.
- **Quality gates**:
  - `npm run lint` -> passed (0 errors, 0 warnings)
  - `npm run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm run build` -> passed (`vite build` exit 0)
  - Vite SSR mock contract & render smoke check -> verified cursor pagination (`20` + `3` -> `null`), `state`/`event_id`/`endpoint_id` filters, `delivery_counts`, and attempt diagnostics under Zod schemas.

## Task B5: Standalone Test Receiver (`tools/receiver/`)
- **Status**: Completed
- **Skills used**: `test-driven-development`, `rust-async-patterns`, `super-code-rust`, `verification-before-completion`
- **Dependencies added (`tools/receiver/Cargo.toml`)**:
  - `axum` (`0.8`): HTTP router and extractors matching `backend/` conventions without workspace coupling.
  - `tokio` (`1.54.1`, features `macros`, `rt-multi-thread`, `net`, `time`, `sync`): Async runtime, `TcpListener`, and `sleep` for `/slow/{ms}`.
  - `serde` (`1.0.229`, `derive`) & `serde_json` (`1.0.154`): Serialize recorded requests, headers, and status responses cleanly as JSON.
  - `chrono` (`0.4.45`, `serde`): RFC3339 UTC timestamps for console logs and `GET /received`.
  - `rand` (`0.10.4`): Random failure sampling for `/flaky?p=0.5`.
  - `tower` (`0.5.3`, dev-dependency, `util`): `ServiceExt::oneshot` in-process route tests without binding ports.
- **Summary**:
  - Created standalone Rust crate `tools/receiver/` (not a workspace member) listening on `0.0.0.0:9000` (overridable via `RECEIVER_BIND_ADDR`).
  - Implemented `/ok`, `/status/{code}` (including bodyless handling for `1xx`/`204`/`304`), `/slow/{ms}` (bounded to `120_000` ms), `/flaky?p=0.5`, and `GET /received` (last 50 recorded requests newest first with headers and body, excluding `GET /received` itself).
  - Prints every incoming request (timestamp, method, URI, status, headers, body) to stdout and added `tools/receiver/README.md`.
- **Assumptions**:
  - Registered `/ok`, `/status/{code}`, `/slow/{ms}`, and `/flaky` with `axum::routing::any` so both `POST` webhook deliveries and `GET` `curl` smoke checks work seamlessly.
  - Capped `/slow/{ms}` at `120_000` ms to prevent accidental multi-hour sleeps while supporting all HookRelay timeouts (`1000..30000` ms).
- **Quality gates**:
  - `cargo fmt --check` (`tools/receiver/`) -> passed (exit 0)
  - `cargo clippy --offline --all-targets -- -D warnings` (`tools/receiver/`) -> passed (0 warnings)
  - `cargo test --offline` (`tools/receiver/`) -> passed (5/5 tests)
  - `cargo run --offline` + `curl` smoke check -> verified `/ok` (200), `/status/503` (503), `/slow/100` (200), `/flaky?p=0.5` (500), `GET /received` (count=4 with headers & body), and stdout request logs.

## Task B6: Live Backend Integration, CI Workflow, Root README, and Accessibility Pass
- **Status**: Completed
- **Skills used**: `github-actions`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Verified live end-to-end integration against AGY-1's backend (`backend/` on `:8080`, `postgres:16-alpine` on `:5432`) and `tools/receiver` (`:9000`) through Vite dev proxy (`VITE_USE_MOCK=false` on `:5173`): `/healthz`, validation error envelopes (`422`), `POST /v1/endpoints` (`whsec_` returned once, omitted in `GET /v1/endpoints`), `POST /v1/events` fan-out (`succeeded` + `failed`), `GET /v1/events` `delivery_counts`, `GET /v1/deliveries` filters, and `GET /v1/deliveries/{id}/attempts` (`http_5xx`, `503`, `{"status":503}`) all passed Zod contract validation with zero contract drift.
  - Added `.github/workflows/ci.yml` with three jobs: `backend` (Postgres 16 service with `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay`, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`), `frontend` (`npm ci`, `npm run lint`, `npm run typecheck`, `npm run build`), and `receiver` (`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `cargo build`).
  - Added root `README.md` covering HookRelay overview, prerequisites, quickstart (`docker compose up -d --wait`, `.env`, `cargo run`, `tools/receiver`, `VITE_USE_MOCK=false npm run dev` and standalone mock mode, `./scripts/smoke.sh`), and quality gate commands based on `docs/progress/agy1.md` RUN NOTES.
  - Completed accessibility pass across `LeftNavPanel.tsx`, `CenterStreamPanel.tsx`, `DeliveriesTableView.tsx`, `EventsListView.tsx`, `RegisterEndpointForm.tsx`, `SendEventForm.tsx`, and `OneTimeSecretCard.tsx`: restored visible `:focus-visible` outlines on inputs/textarea (removed `focus:outline-none`), added `aria-current="page"` and `<nav aria-label="Primary">`, explicit `htmlFor`/`id` filter labels, `aria-label` on tables and the auto-refresh switch, and `role="alert"` on inline form field errors.
- **Assumptions**:
  - `.github/workflows/ci.yml` uses `postgres:16-alpine` matching `docker-compose.yml` and runs full `fmt`/`clippy`/`test`/`build` gates for `tools/receiver/` in addition to `cargo build`.
- **Quality gates**:
  - `.github/workflows/ci.yml` YAML validation -> passed
  - `frontend`: `npm run lint` -> passed (0 errors, 0 warnings); `npm run typecheck` -> passed; `npm run build` -> passed
  - `tools/receiver`: `cargo fmt --check` -> passed; `cargo clippy --offline --all-targets -- -D warnings` -> passed; `cargo test --offline` -> passed (5/5); `cargo build --offline` -> passed
  - `backend`: `cargo fmt --check` -> passed; `cargo clippy --offline --all-targets -- -D warnings` -> passed; `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay cargo test --offline` -> passed (33/33)
  - Live `VITE_USE_MOCK=false` + backend + receiver + Postgres E2E check -> passed with zero Zod contract drift.


---

## Milestone 2 Alignment & Skills Check (AGY-2)

- **Anti-Skills path**: `/home/dutta/agent-skills/Anti-Skills`
- **Anti-Skills commit SHA**: `518d844842614ce6f033bceb02f78e29712a9b41`
- **Git state observed**: `origin/main` is at `9dfceb1`; local `main` is ahead at `df30d7d` (`second milestone`). `m1-complete` tag, updated `AGENTS.md`, and `docs/MILESTONE_2.md` were not present on disk, so M2 API contract details were cross-checked directly against `backend/src/models.rs`, `backend/src/routes.rs`, `backend/src/error.rs`, and `backend/src/services/events.rs`.
- **Applicable Anti-Skills for M2 (data-heavy UI, timelines, accessibility, tooling)**:
  - `baseline-ui` & `ui-a11y` / `accessibility` — WCAG 2.2 AA contrast, keyboard navigation, accessible tables/drawers/live status updates, and `tabular-nums` data density.
  - `uxui-principles` & `ui-review` — clear delivery state hierarchy, timeline readability (`next_attempt_at`, attempt durations, retry history), and non-destructive controls.
  - `react-patterns` & `typescript-expert` — strict Zod contract validation, timer cleanup, and controllable mock simulation.
  - `concise-planning`, `lint-and-validate`, & `verification-before-completion` — incremental validation and verified quality gates before reporting.

## Task D1: M2 Types, Zod Schemas, Client, and Timer-Driven Controllable Mock
- **Status**: Completed
- **Skills used**: `concise-planning`, `typescript-expert`, `react-patterns`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/api/types.ts](file:///home/dutta/hookrelay/frontend/src/api/types.ts): added `BulkReplayRequestSchema` (`z.infer<typeof BulkReplayRequestSchema>`) and added `status: 200 | 202` to `CreateEventResult` alongside M2 schemas (`DeliveryStateSchema`, `ApiErrorCodeSchema` with `idempotency_conflict` / `invalid_state`, `HealthzResponseSchema` with `redis`, `DeliveryCountsSchema`, `DeliverySchema` with `max_attempts`/`next_attempt_at`, `AttemptSchema` with `next_retry_at`, `StatsResponseSchema`, `BulkReplayResponseSchema`).
  - Updated [frontend/src/api/client.ts](file:///home/dutta/hookrelay/frontend/src/api/client.ts): exposed HTTP `status` from `requestJsonWithHeaders`, ensured `Idempotency-Key` is forwarded whenever provided (including invalid/blank values so `422` validation triggers), verified `202` (new) vs `200` (`Idempotent-Replayed: true`) in DEV contract checks, and exposed `replayed` + `status` on `CreateEventResult`.
  - Upgraded [frontend/src/api/mock.ts](file:///home/dutta/hookrelay/frontend/src/api/mock.ts): implemented full timer-driven async worker simulation (`pending -> delivering -> retrying` with computed future `next_attempt_at` and `next_retry_at` -> `succeeded` or `dead`), tracked active timers and cycle attempts cleanly across `resetMockStore()`, added `BulkReplayRequestSchema` validation + oldest-first ordering in `bulkReplayDeliveries`, enforced `Idempotency-Key` (`202` vs `200` replay vs `409 idempotency_conflict` vs `422 validation_error`) and `409 invalid_state` on non-dead replay, and exported controllable mock failure/timing helpers (`setMockFailureConfig`, `setMockGlobalFailureRule`, `setMockEndpointRule`, `setMockTiming`, `getMockBehaviorConfig`, `resetMockBehaviorConfig`) supporting `auto`, `succeed`, `fail`, `fail_then_succeed`, and `flaky` modes.
- **Assumptions**:
  - Seeded initial mock deliveries (`pending`, `delivering`, `retrying`, `succeeded`, `dead`) remain static until a new event is sent or a `dead` delivery is replayed so first-load UI snapshots consistently display all 5 states, while all newly created or replayed deliveries progress through the live timer lifecycle.
  - Default mock retry schedule uses short realistic bounds (`[1500, 3000, 6000, ...]` ms with jitter) and `maxAttempts: 8`, both configurable via `setMockTiming()` for fast tests or UI demos.
- **Quality gates & verification**:
  - `npm run lint` -> passed (0 errors, 0 warnings)
  - `npm run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm run build` -> passed (`vite build` exit 0)
  - Mock lifecycle & idempotency/replay verification (Vite SSR against `src/api/client.ts` + `src/api/mock.ts`) -> passed (`202` new -> `pending` -> `delivering` -> `retrying` with future `next_attempt_at` -> `succeeded`; `fail` to `dead`; `409 invalid_state`; `replayDelivery` & `bulkReplayDeliveries`; `200` idempotent replay, `409 idempotency_conflict`, `422 validation_error`).
  - HTTP client verification (`VITE_USE_MOCK=false` with stubbed `fetch`) -> passed (`202` + `Idempotency-Key`, `200` + `Idempotent-Replayed: true`, `409 idempotency_conflict`, `/v1/stats`, `/v1/deliveries/{id}/replay`, `/v1/deliveries/replay`).
  - `App.tsx` SSR load check -> passed (`App loaded: function`).

## Task D2: Event Composer Idempotency-Key, "Send twice" Demo, Plain-Language 409, and Live Delivery Polling
- **Status**: Completed
- **Skills used**: `react-patterns`, `typescript-pro`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/api/validation.ts](file:///home/dutta/hookrelay/frontend/src/api/validation.ts): added `MAX_IDEMPOTENCY_KEY_LENGTH` (`255`) and `validateIdempotencyKeyValue` (optional printable ASCII validation matching `backend/src/services/events.rs`).
  - Updated [frontend/src/components/SendEventForm.tsx](file:///home/dutta/hookrelay/frontend/src/components/SendEventForm.tsx):
    - Kept optional `Idempotency-Key` input with `Generate` and `Clear` actions and inline ASCII/length validation.
    - Added a `"Send twice"` demo button (`handleSendTwice`) that sends the event twice sequentially using the current or auto-generated `Idempotency-Key` and summarizes `#1 HTTP 202 -> #2 HTTP 200`.
    - Upgraded the `Idempotent-Replayed: true` indicator to a prominent `"Duplicate request: original returned"` badge alongside `HTTP 200` and `Idempotent-Replayed: true`.
    - Added a plain-language `HTTP 409` (`idempotency_conflict`) explanation banner explaining why the request was rejected and offering one-click `Generate new key` / `Clear key` recovery buttons.
    - Added live `1500 ms` polling (`apiClient.listDeliveries({ event_id, limit: 200 })`) whenever any returned delivery is `pending`, `delivering`, or `retrying`, stopping automatically once all deliveries settle (`succeeded` or `dead`), and displaying attempt counts and retry timestamps live.
  - Updated [frontend/src/components/RightInspectorPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/RightInspectorPanel.tsx) and [frontend/src/App.tsx](file:///home/dutta/hookrelay/frontend/src/App.tsx): wired `onDeliveriesUpdated` (`handleEventDeliveriesUpdated`) and `countDeliveryStates` so the main deliveries list, event `delivery_counts`, and sidebar stats stay synced during live polling.
- **Assumptions**:
  - Clicking `"Send twice"` when `Idempotency-Key` is blank automatically generates a key and writes it into the input field so the duplicate-protection flow works in one click and remains inspectable/repeatable.
  - Live polling in `SendEventForm` uses `1500 ms` (within the 1–2s requirement) while any delivery for the displayed event is `pending`, `delivering`, or `retrying`.
- **Quality gates & verification**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
  - Vite SSR render + mock lifecycle/idempotency verification -> passed (`SendEventForm` static render with `Idempotency-Key`/`Generate`/`Send twice`, `202` pending -> `200` `Idempotent-Replayed: true`, `409 idempotency_conflict`, and settled `succeeded`/`dead` states after mock worker cycle).

## Task D3: Stats Bar, Live Countdowns, 2s In-Flight Auto-Poll, Dead Letters Tab, Confirm Dialog, and Toasts
- **Status**: Completed
- **Skills used**: `react-patterns`, `typescript-pro`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/utils/format.ts](file:///home/dutta/hookrelay/frontend/src/utils/format.ts): added `formatDurationSecs` (for `oldest_pending_age_secs`) and `formatCountdown` (for live `next_attempt_at` countdowns on `retrying`/`pending` rows).
  - Created [frontend/src/components/StatsBar.tsx](file:///home/dutta/hookrelay/frontend/src/components/StatsBar.tsx): displays `pending`, `delivering`, `retrying`, `succeeded`, `dead`, and `oldest pending age` from `GET /v1/stats` with clickable state tiles that filter Deliveries or open Dead letters.
  - Created [frontend/src/components/ConfirmDialog.tsx](file:///home/dutta/hookrelay/frontend/src/components/ConfirmDialog.tsx): accessible `alertdialog` modal with `Escape` support and loading state for confirming `"Replay all dead"` with the exact target endpoint/filter and delivery count.
  - Created [frontend/src/components/ToastRegion.tsx](file:///home/dutta/hookrelay/frontend/src/components/ToastRegion.tsx): accessible bottom-right toast notifications (`success`, `info`, `warning`, `error`) with auto-dismiss and manual dismiss.
  - Updated [frontend/src/components/DeliveriesTableView.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveriesTableView.tsx): added 1-second live `next_attempt_at` countdowns (`retry in …` / `next in …` / `due now`) on `retrying` and `pending` rows, `deadLettersMode` (`state=dead`), per-row `Replay` buttons, and `"Replay all dead"` action wired to the confirmation dialog.
  - Updated [frontend/src/components/LeftNavPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/LeftNavPanel.tsx), [frontend/src/components/CenterStreamPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/CenterStreamPanel.tsx), and [frontend/src/App.tsx](file:///home/dutta/hookrelay/frontend/src/App.tsx): added the `"Dead letters"` navigation tab (`state=dead`), mounted `StatsBar`, switched auto-poll to `2000 ms` (`IN_FLIGHT_POLL_INTERVAL_MS`) active while work is in flight (`pending`/`delivering`/`retrying`), added exact dead-count resolution for `"Replay all dead"` behind `ConfirmDialog`, and handled `409 invalid_state` gracefully with a warning toast + automatic list refresh.
- **Assumptions**:
  - When `"Dead letters"` is active and all pages are loaded (`next_cursor === null`), the confirmation dialog uses `deliveries.length` directly; otherwise it queries `GET /v1/deliveries?state=dead` (capped at `1000`, matching backend `MAX_BULK_REPLAY_LIMIT`) to show the exact count for the selected endpoint/filters.
  - Auto-polling runs at `2000 ms` while `Auto 2s` is enabled and any delivery is `pending`, `delivering`, or `retrying`, and pauses automatically once all work settles.
- **Quality gates & verification**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
  - Vite SSR render + mock Task D3 verification -> passed (`StatsBar` 6 metrics, `LeftNavPanel` `Dead letters` tab, `DeliveriesTableView` live `retry in ...` countdown + `Replay all dead`, `ConfirmDialog` `alertdialog`, `ToastRegion`, `replayDelivery` -> `409 invalid_state`, and endpoint-scoped `bulkReplayDeliveries`).

## Task D4: Delivery Drawer Timeline / Waterfall, Backoff Gaps, Scheduled Marker, Dead End State, and Text Alternative
- **Status**: Completed
- **Skills used**: `react-patterns`, `typescript-pro`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/api/mock.ts](file:///home/dutta/hookrelay/frontend/src/api/mock.ts): expanded seeded dead delivery `del4Id` (`attempt_count: 8`) to a full 8-attempt retry chain across `connect`, `http_5xx`, and `timeout` with increasing `next_retry_at` backoff gaps, and set seeded retrying delivery `del3Id` to `Date.now() + 252_000` (`4m 12s`) so both long retry chains and live scheduled retry markers are immediately inspectable on the mock.
  - Created [frontend/src/components/DeliveryTimelineWaterfall.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveryTimelineWaterfall.tsx):
    - Renders one keyboard-focusable bar per attempt sized proportionally to `duration_ms` (clamped minimum width for small durations), colored by `error_class`, and paired with plain-language outcome labels + `ERROR_CLASS_EXPLANATIONS`.
    - Computes and labels backoff gaps between attempts from `next_retry_at` (`Backoff gap: …`).
    - Renders a live-updating dashed marker (`next attempt in …`) for scheduled `retrying`/`pending` deliveries and a `"dead: attempts exhausted"` end-state card with an inline `Replay` button for `dead` deliveries.
    - Provides both a keyboard-accessible `Waterfall` / `Text list` view toggle and an `sr-only` (when in waterfall mode) semantic `<ol aria-label="Delivery timeline text alternative">` for screen readers, stacked cleanly for small screens.
  - Updated [frontend/src/components/RightInspectorPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/RightInspectorPanel.tsx): integrated `DeliveryTimelineWaterfall` above the detailed Attempts list so activating any waterfall bar highlights and scrolls to the corresponding attempt card and response snippet.
- **Assumptions**:
  - Stacked attempt bars vertically rather than along a horizontal time axis so 8+ attempt chains remain readable inside narrow mobile/drawer viewports (`<= 448px`) without horizontal scrolling.
  - Backoff gaps use `next_retry_at - (started_at + duration_ms)` (falling back to `next_retry_at - started_at` when negative, or `nextAttempt.started_at` when `next_retry_at` is null) so both sub-second mock retries and multi-hour backoffs display accurate durations.
- **Quality gates & verification**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
  - Vite SSR render + mock Task D4 verification -> passed (`del3Id` 3-attempt retrying chain with `Backoff gap:`, `next attempt in 4m ...`, and `Delivery timeline text alternative`; `del4Id` 8-attempt long retry chain across `connect`/`http_5xx`/`timeout` ending in `dead: attempts exhausted` + `Replay` button; `RightInspectorPanel` SSR render check).

## Task D5: Named Chaos Receivers (`tools/receiver`), Console "Lab" Panel, and `docs/DEMO.md`
- **Status**: Completed
- **Skills used**: `react-patterns`, `typescript-pro`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None (`tower-http` `0.7.1` with `cors` feature was already present in `tools/receiver/Cargo.toml`)
- **Summary**:
  - Verified and extended [tools/receiver/src/main.rs](file:///home/dutta/hookrelay/tools/receiver/src/main.rs): kept all M1 routes (`/ok`, `/status/{code}`, `/slow/{ms}`, `/flaky`, `GET /received`) alongside M2 named chaos receivers (`/r/{name}`, `GET`/`PUT /r/{name}/config`, `GET`/`DELETE /r/{name}/received`, `CorsLayer::permissive()`), and added `named_receiver_cors_preflight_and_config_bounds` covering `OPTIONS` CORS preflight, `latency_ms` / `fail_status` bounds, and receiver name validation.
  - Created [frontend/src/api/receiver.ts](file:///home/dutta/hookrelay/frontend/src/api/receiver.ts): typed CORS client (`RECEIVER_BASE_URL` defaulting to `http://localhost:9000`, overridable via `VITE_RECEIVER_URL`) with Zod validation (`ReceiverConfigSchema`, `NamedReceivedResponseSchema`) for `getConfig`, `updateConfig`, `listReceived`, and `clearReceived`.
  - Created [frontend/src/components/LabPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/LabPanel.tsx) and wired the `lab` (`Lab`) section into [frontend/src/components/LeftNavPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/LeftNavPanel.tsx), [frontend/src/components/CenterStreamPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/CenterStreamPanel.tsx), and [frontend/src/App.tsx](file:///home/dutta/hookrelay/frontend/src/App.tsx):
    - Receiver name selector (`demo`, `chaos`, `slow-erp`, or custom `[a-zA-Z0-9._-]{1,64}`), `failure_rate` (`0..1`) and `latency_ms` (`0..30000`) sliders, `fail_status` selector, quick chaos presets, and `PUT /r/{name}/config` sync.
    - `"Create endpoint for this receiver"` action posting `{ url: "http://localhost:9000/r/{name}", timeout_ms: 5000, event_types: [] }` to `/v1/endpoints` while preserving the Lab view and revealing the one-time `whsec_` secret card.
    - Live `1.5s` polling list of received requests from `GET /r/{name}/received` with status badges, `hookrelay-attempt` / `webhook-id` chips, expandable headers, formatted JSON body preview, and `DELETE /r/{name}/received` clear action.
  - Created [docs/DEMO.md](file:///home/dutta/hookrelay/docs/DEMO.md): step-by-step Definition of Done demo script ready for screen recording (Postgres + Redis, backend + worker, `tools/receiver`, `VITE_USE_MOCK=false`, Lab, Idempotency-Key `"Send twice"` & `409`, Waterfall timeline, Dead letters replay, and `./scripts/smoke.sh`).
- **Assumptions**:
  - `LabPanel` defaults to `http://localhost:9000` (and reads `VITE_RECEIVER_URL` if set) directly over CORS rather than adding a Vite proxy rule, matching the `CorsLayer::permissive()` design on `tools/receiver` and ensuring `"Create endpoint for this receiver"` registers `http://localhost:9000/r/{name}` for backend delivery.
- **Quality gates & verification**:
  - `cargo fmt --check --manifest-path tools/receiver/Cargo.toml` -> passed (exit 0)
  - `cargo clippy --offline --manifest-path tools/receiver/Cargo.toml --all-targets -- -D warnings` -> passed (0 warnings)
  - `cargo test --offline --manifest-path tools/receiver/Cargo.toml` -> passed (7/7 tests)
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
  - Live `hookrelay-receiver` + `receiverClient` + `LabPanel` SSR verification -> passed (`getConfig`, `updateConfig` 503 + latency, `POST /r/demo` returning `503` then `200` with CORS headers, `listReceived`, `clearReceived`, `createEndpoint`, and `LabPanel` / `LeftNavPanel` renders).

## Task D6: CI Workflow, M2 README Quickstart & Demo Outline, Vitest Countdown & Timeline Tests, and Live `docs/DEMO.md` E2E Walkthrough
- **Status**: Completed
- **Skills used**: `vitest-skill`, `github-actions`, `react-patterns`, `typescript-pro`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added (`frontend/package.json` devDependencies)**:
  - `vitest` (`^5.1.2`): Vite-native unit and component test runner for countdown and timeline tests.
  - `@testing-library/react` (`^16.3.3`), `@testing-library/jest-dom` (`^8.0.0`), `@testing-library/user-event` (`^14.6.14`), and `jsdom` (`^31.0.1`): DOM rendering and accessible query assertions for `DeliveriesTableView` and `DeliveryTimelineWaterfall`.
- **Summary**:
  - Updated [.github/workflows/ci.yml](file:///home/dutta/hookrelay/.github/workflows/ci.yml): confirmed `postgres:16-alpine` and `redis:7` services (`DATABASE_URL` + `REDIS_URL`) on the `backend` job (`Backend (Rust + Postgres 16 + Redis 7)`), added `npm test` (Vitest) to the `frontend` job alongside `lint`, `typecheck`, and `build`, and preserved the `receiver` job (`fmt`, `clippy`, `test`, `build`).
  - Updated [README.md](file:///home/dutta/hookrelay/README.md) from `docs/progress/agy1.md` M2 RUN NOTES: added fast-retry `RETRY_SCHEDULE_SECS=1,1,1,1,1,1,1` demo instructions, the 6-scene **Demo Outline** pointing to [docs/DEMO.md](file:///home/dutta/hookrelay/docs/DEMO.md), `./scripts/smoke_m2.sh --spawn-backend` alongside `./scripts/smoke.sh`, and `npm test` in frontend quality gates.
  - Added Vitest configuration ([frontend/vitest.config.ts](file:///home/dutta/hookrelay/frontend/vitest.config.ts), [frontend/src/test/setup.ts](file:///home/dutta/hookrelay/frontend/src/test/setup.ts)) and `"test"` / `"test:watch"` scripts in [frontend/package.json](file:///home/dutta/hookrelay/frontend/package.json):
    - [frontend/src/utils/format.test.ts](file:///home/dutta/hookrelay/frontend/src/utils/format.test.ts): 7 tests covering `formatDurationSecs` and `formatCountdown` (`due now`, partial-second ceiling rounding, multi-minute/hour/day formatting, invalid timestamps).
    - [frontend/src/components/DeliveriesTableView.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveriesTableView.test.tsx): fake-timer test verifying 1-second live countdown updates on `retrying` and `pending` rows until `due now`.
    - [frontend/src/components/DeliveryTimelineWaterfall.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveryTimelineWaterfall.test.tsx): 5 tests covering loading skeleton, empty state, proportional attempt bars and click selection, backoff gaps, live scheduled retry marker countdown, in-flight `delivering` banner, `dead: attempts exhausted` + `Replay` action, and accessible `Waterfall` / `Text list` toggle + `sr-only` text alternative.
  - Added an inline SVG favicon to [frontend/index.html](file:///home/dutta/hookrelay/frontend/index.html) to eliminate `/favicon.ico` 404 noise during live browser walkthroughs.
  - Walked [docs/DEMO.md](file:///home/dutta/hookrelay/docs/DEMO.md) end to end in headless Firefox (`VITE_USE_MOCK=false` on `:5173`, `backend` on `:8080`, `tools/receiver` on `:9000`, `postgres:16-alpine`, `redis:7`) plus `./scripts/smoke.sh` and `./scripts/smoke_m2.sh`: verified Scenes 1–6 with zero console errors, zero unexpected HTTP errors, and zero contract mismatches.
- **Assumptions**:
  - Added `npm test` to both `frontend/package.json` and the `frontend` job in `.github/workflows/ci.yml` so Vitest countdown and timeline tests run automatically in CI alongside `lint`, `typecheck`, and `build`.
- **Quality gates & verification**:
  - `.github/workflows/ci.yml` YAML validation -> passed
  - `frontend`: `npm run lint` -> passed (0 errors, 0 warnings); `npm run typecheck` -> passed; `npm test` -> passed (3 test files, 13 tests); `npm run build` -> passed
  - `tools/receiver`: `cargo fmt --check` -> passed; `cargo clippy --offline --all-targets -- -D warnings` -> passed; `cargo test --offline` -> passed (7/7)
  - `backend`: `cargo fmt --check` -> passed; `cargo clippy --offline --all-targets -- -D warnings` -> passed; `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test --offline` -> passed (60/60)
  - Live `./scripts/smoke.sh` + `./scripts/smoke_m2.sh` + headless Firefox `docs/DEMO.md` walkthrough (`VITE_USE_MOCK=false`) -> passed with 0 console errors and 0 unexpected HTTP errors.

---

## Milestone 3: Receiver Signing & Console Additions (AGY-2)

- **Scope**: Implemented Milestone 3 `tools/receiver` signature verification (`signing_secret`, `reject_invalid`, `signature_valid`) and React console updates per `docs/MILESTONE_3.md` (Endpoint circuit breaker controls & secret rotation dialog + Node/Python/Go copy snippets, client-side Web Crypto Verify Playground, SSRF Attack Lab with 10 presets & 422 test button, EventSource live stream with polling fallback & circuit toasts, and `blocked` / `held: circuit open` badges).
- **Skills used**: `kinetic-editorial-frontend` (Mode 2), `react-patterns`, `vitest-skill`, `rust-pro`, `lint-and-validate`, `verification-before-completion`. (Anti-Skills SHA `518d844842614ce6f033bceb02f78e29712a9b41`.)
- **Dependencies added (`tools/receiver/Cargo.toml`)**:
  - `base64@0.23.1`: Decode `whsec_<base64>` signing keys and encode computed HMAC-SHA256 digests in the test receiver.
  - `hmac@0.13.0`: Verify Standard Webhooks `v1,<sig>` headers against exact request body bytes.
  - `sha2@0.11.3`: SHA-256 hash primitive for HMAC verification.
  - `subtle@2.6.1`: Constant-time comparison across space-separated `webhook-signature` signatures.
- **Files added / updated**:
  - `tools/receiver/{Cargo.toml,Cargo.lock,src/main.rs}`
  - `frontend/src/api/{types.ts,receiver.ts,client.ts,mock.ts}`
  - `frontend/src/utils/{standardWebhooks.ts,standardWebhooks.test.ts}`
  - `frontend/src/components/{EndpointDetailSection.tsx,VerifyPlaygroundPanel.tsx,AttackLabPanel.tsx,AttackLabPanel.test.tsx,StatusBadge.tsx,StatsBar.tsx,DeliveriesTableView.tsx,DeliveryTimelineWaterfall.tsx,DeliveryTimelineWaterfall.test.tsx,LabPanel.tsx,RightInspectorPanel.tsx,LeftNavPanel.tsx,CenterStreamPanel.tsx}`
  - `frontend/src/App.tsx`, `README.md`
- **Key assumptions**:
  - Client-side Verify Playground uses browser Web Crypto (`crypto.subtle`) so signing secrets entered for verification never leave the browser.
  - EventSource (`GET /v1/stream`) falls back gracefully to periodic polling on transport errors or when running against the in-memory mock (`VITE_USE_MOCK`).
- **Verification**:
  - `tools/receiver`: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` -> 8 passed, 0 failed.
  - `frontend`: `npm run lint`, `npm run typecheck`, `npm test` (5 test files, 16 tests passed), `npm run build` -> all exited 0.


### M3 Anti-Skills Re-Check & Scope Alignment (AGY-2)
- **Git state observed**: `git pull --rebase origin main` succeeded (`Current branch main is up to date`). Local `main` (`d36367a`) is ahead of `origin/main` (`530b6d8`) by 1 commit (`changes  for milestone 3`), which already contains an initial M3 implementation across backend, receiver, and frontend.
- **Anti-Skills path check**: `/home/dutta/agent-skills/Anti-Skills` is not present on disk in this workspace; global Anti-Skills are installed under `/home/dutta/.gemini/config/plugins/skills-*/` (referenced against previously logged SHA `518d844842614ce6f033bceb02f78e29712a9b41`) and `/home/dutta/.gemini/config/skills/kinetic-editorial-frontend/`.
- **Applicable Anti-Skills for M3**:
  - **UI**: `kinetic-editorial-frontend` (Mode 2: Product/App/Dashboard UI — `oklch` base + 1 accent, hairlines, `dvh`/`svh`, `tabular-nums`, `<= 300ms` feedback), `baseline-ui` (tailwind defaults, `AlertDialog` for destructive/reset actions, skeletons, `<= 200ms` interaction feedback, empty state next actions), `uxui-principles` & `design-ux` (clear state hierarchy and recovery flows), `react-patterns`, `vitest-skill`.
  - **Security UX**: `api-security-best-practices` (safe secret/error handling), `frontend-mobile-security-xss-scan` (safe rendering of untrusted headers/bodies/SSRF URLs without XSS), `production-audit` (webhook signing & secret hygiene — one-time secret reveal, client-side Web Crypto verification).
  - **Accessibility**: `fixing-accessibility` & `accessibility` (WCAG 2.2 AA — `4.5:1`/`3:1` contrast, `24x24` minimum targets, `:focus-visible` outlines, `aria-label` on icon-only controls, `aria-describedby`/`aria-invalid` form errors, `aria-live` announcements without relying solely on toasts, keyboard Tab/`Escape` support).
  - **Lifecycle**: `concise-planning`, `lint-and-validate`, `verification-before-completion`.

## Task F1: M3 Types, Zod Schemas, Client, Mock Simulation, and EventSource-Like Emitter
- **Status**: Completed
- **Skills used**: `concise-planning`, `react-patterns`, `vitest-skill`, `api-security-best-practices`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/api/types.ts](file:///home/dutta/hookrelay/frontend/src/api/types.ts): added `SsrfCheckRequestSchema`, `SseResyncSchema`, `SseEventNameSchema`, and `SseStreamEvent` alongside M3 schemas (`blocked` delivery state & error class, `error_detail`, `EndpointCircuitSchema`, `RotateSecretRequestSchema`/`RotateSecretResponseSchema`, `SsrfCategorySchema`, `SsrfCheckResponseSchema`, and SSE payload schemas).
  - Upgraded [frontend/src/api/mock.ts](file:///home/dutta/hookrelay/frontend/src/api/mock.ts):
    - Implemented deterministic Standard Webhooks (`whsec_<base64>`) secret tracking, `rotateEndpointSecret` overlap expiration (`expiresAt`), multi-signature header generation (`signStandardWebhookSync` / `verifyStandardWebhookSync`), and attempt signing result tracking (`getMockAttemptSigningResult`, `getMockEndpointSecretsMeta`).
    - Implemented durable-style circuit breaker transitions with timers (`closed -> open -> half_open -> closed | open` with doubled backoff up to `circuitMaxOpenSecs`, single probe claim via `probeInFlight`, held `pending`/`retrying` deliveries without consuming `attempt_count`, `resetEndpointCircuit` wake-up, and excluding `blocked` attempts from `consecutive_failures`).
    - Fixed `executeMockAttempt` to transition send-time SSRF failures to terminal `'blocked'` (`next_attempt_at: null`, `409 invalid_state` on replay) and updated `createEvent` fan-out to include `paused`/`degraded` endpoints and emit `event.created` + `delivery.updated` SSE events.
    - Added `MockEventSource` (`EventSource`-compatible emitter with `readyState`, `onopen`, `onerror`, `addEventListener`, `removeEventListener`, `close()`, `?endpoint_id=` filtering, and `emitMockSseResync()`).
    - Expanded `simulateMockSsrfCheck` to cover all 10 Attack Lab presets plus decimal/hex/octal IPv4 normalization and full IPv6 ranges (`::`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`, `::ffff:0:0/96`, `64:ff9b::/96`, `2002::/16`, `2001::/32`, `fd00:ec2::254`).
    - Added `mockReceiverApi` (`getConfig`, `updateConfig`, `listReceived`, `clearReceived`, `receiveSimulated`) supporting `signing_secret`, `reject_invalid` (`401`), and `signature_valid` (`true | false | null`).
  - Updated [frontend/src/api/client.ts](file:///home/dutta/hookrelay/frontend/src/api/client.ts) to drive `subscribeStream` through `createMockEventSource(endpointId)` when `USE_MOCK` is enabled so both mock and live modes share the same `EventSource` listener and Zod parsing pipeline.
  - Updated [frontend/src/api/receiver.ts](file:///home/dutta/hookrelay/frontend/src/api/receiver.ts) with `ReceiverConfigUpdateSchema`, `USE_RECEIVER_MOCK`, and `createReceiverClient(useMock)` delegating to `mockReceiverApi` in mock mode while keeping HTTP `fetch` for live `tools/receiver`.
  - Added [frontend/src/api/m3ContractAndMock.test.tsx](file:///home/dutta/hookrelay/frontend/src/api/m3ContractAndMock.test.tsx) (7 tests covering SSRF presets & encodings, terminal `blocked` state & `409`, secret rotation & multi-signature headers, circuit timer transitions & reset, `MockEventSource` & `resync`, receiver `signing_secret`/`signature_valid`, and full `<App />` render against the mock).
- **Assumptions**:
  - Used deterministic synchronous SHA-256 + HMAC-SHA256 inside `mock.ts` so timer-driven circuit transitions and signing simulations run deterministically under Vitest fake timers without async threadpool jitter, while `standardWebhooks.ts` (Verify Playground) remains on browser Web Crypto (`crypto.subtle`).
  - Kept `mockAllowPrivateTargets` defaulting to `false` to match backend code defaults and Attack Lab preset blocking; controllable via `setMockAllowPrivateTargets(true)` for dev/test scenarios.
- **Quality gates**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend test` -> passed (6 test files, 23/23 tests)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
- **Next task**: Task F2 (ready when sent).


## Task F2: Endpoint Detail View, Live Circuit Countdown, Accessible Rotate-Secret Dialog, and Standard Webhooks Snippets
- **Status**: Completed
- **Skills used**: `kinetic-editorial-frontend` (Mode 2), `fixing-accessibility`, `react-patterns`, `vitest-skill`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/components/EndpointDetailSection.tsx](file:///home/dutta/hookrelay/frontend/src/components/EndpointDetailSection.tsx):
    - Upgraded `CircuitStateBadge` to display a live 1-second `tabular-nums` countdown (`open · in 48s` / `open · due now`) whenever `openUntil` is set, ticking internally when no external `nowMs` is passed.
    - Verified and updated `standardwebhooks` verification snippets for **Node.js** (`npm install standardwebhooks`, `new Webhook(process.env.WEBHOOK_SECRET)` + `wh.verify`), **Python** (`pip install standardwebhooks`, `from standardwebhooks.webhooks import Webhook` + `wh.verify`), and **Go** (`go get github.com/standard-webhooks/standard-webhooks/libraries/go`, `standardwebhooks.NewWebhook(os.Getenv("WEBHOOK_SECRET"))` + `wh.Verify(payload, r.Header)`) against current `standard-webhooks` library READMEs.
    - Added full WAI-ARIA `tablist` / `tab` / `tabpanel` keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`, roving `tabIndex`), keyboard-scrollable `<pre tabIndex={0}>`, and clipboard copy feedback with `aria-live="polite"`.
    - Kept `Reset Circuit` button wired to `POST /v1/endpoints/{id}/circuit/reset` with `aria-busy` and descriptive disabled tooltip.
  - Created [frontend/src/components/RotateSecretDialog.tsx](file:///home/dutta/hookrelay/frontend/src/components/RotateSecretDialog.tsx):
    - Accessible modal dialog (`role="dialog"`, `aria-modal="true"`, `aria-labelledby`, `aria-describedby`) with focus trap (`Tab` / `Shift+Tab`), initial focus on the overlap seconds input, focus restoration on close, and capture-phase `Escape` handling (`stopPropagation`) so closing the dialog leaves `RightInspectorPanel` open.
    - Overlap seconds input (`0..604800`, default `86400`) with quick preset toggles (`0s`, `1h`, `24h`, `7d`) and inline `role="alert"` validation.
    - Transitions in-place to the one-time `whsec_...` reveal step with select-on-focus input, `Copy` button + `aria-live="polite"` confirmation, and memory wipe on close.
  - Updated [frontend/src/components/StatusBadge.tsx](file:///home/dutta/hookrelay/frontend/src/components/StatusBadge.tsx), [frontend/src/components/RightInspectorPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/RightInspectorPanel.tsx), [frontend/src/components/CenterStreamPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/CenterStreamPanel.tsx), and [frontend/src/components/LeftNavPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/LeftNavPanel.tsx):
    - Distinct visual styling for `paused` (`orange`) alongside `active` (`emerald`), `degraded` (`amber`), and `disabled` (`rose`).
    - Propagated `openUntil` to `CircuitStateBadge` in Endpoint list, sidebar, and Endpoint detail header, added plain-language status descriptions for `active`/`degraded`/`paused`/`disabled`, and guarded `RightInspectorPanel`'s `Escape` handler when a modal dialog is open.
  - Added [frontend/src/components/EndpointDetailSection.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/EndpointDetailSection.test.tsx) (5 Vitest tests covering 1s live circuit countdown, `active`/`degraded`/`paused` display, mock circuit reset, keyboard-accessible rotate-secret dialog + overlap validation + one-time secret copy + `Escape` drawer preservation, and keyboard tab switching + copy for Node/Python/Go snippets).
- **Assumptions**:
  - Conditional mounting in `RotateSecretDialog` ensures ephemeral secret state is initialized cleanly on open and cleared from memory immediately on close without calling `setState` inside `useEffect`.
- **Quality gates**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend test -- --run` -> passed (7 test files, 28/28 tests)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
- **Next task**: Task F3 (ready when sent).


## Task F3: Client-Side Web Crypto Verify Playground, Multi-Signature Support, and Spec-Vector Tests
- **Status**: Completed
- **Skills used**: `vitest-skill`, `api-security-best-practices`, `react-patterns`, `fixing-accessibility`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/utils/standardWebhooks.ts](file:///home/dutta/hookrelay/frontend/src/utils/standardWebhooks.ts):
    - Added explicit `webhook-id` emptiness and non-integer `webhook-timestamp` (`malformed header`) checks plus safe-integer overflow check (`timestamp outside tolerance`), while preserving exact 300s inclusive tolerance boundaries.
    - Exposed `matchedIndex` and `signatureCount` on `VerifyPlaygroundResult` so multi-signature headers (`v1,<old> v1,<new>`, plus ignored unknown versions like `v2a,...`) report which signature matched.
    - Expanded `body altered (whitespace/encoding)` detection with CRLF/LF normalization and UTF-8 BOM stripping/insertion alongside JSON re-serialization and `lastVerifiedBody` comparison.
  - Updated [frontend/src/components/VerifyPlaygroundPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/VerifyPlaygroundPanel.tsx):
    - Named the primary reset/demo CTA `"Load example"`, added `"Test multi-sig (rotation)"` alongside `"Mutate whitespace (format JSON)"`, `"Expire timestamp (-10m)"`, `"Test wrong secret"`, `"Test bad secret encoding"`, and `"Test malformed header"`.
    - Displayed multi-signature match badges (`N signatures · #M matched`), eliminated initial mount `malformed header` flash by tracking `ready`, and linked input helper hints (`aria-describedby`).
  - Expanded [frontend/src/utils/standardWebhooks.test.ts](file:///home/dutta/hookrelay/frontend/src/utils/standardWebhooks.test.ts) (4 tests covering the official Standard Webhooks spec vector, 32-byte UTF-8 vector, multi-signature + `v2a` headers, ±300s/±301s tolerance boundaries, and all 5 failure reasons) and added [frontend/src/components/VerifyPlaygroundPanel.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/VerifyPlaygroundPanel.test.tsx).
- **Assumptions**:
  - Non-integer or empty `webhook-timestamp` and empty `webhook-id` headers classify as `'malformed header'`, reserving `'timestamp outside tolerance'` for valid integer timestamps outside ±300s (or out of safe integer bounds).
- **Quality gates**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend test -- --run` -> passed (8 test files, 31/31 tests)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
- **Next task**: Task F4 (ready when sent).


## Task F4: SSRF Attack Lab, Effective Policy Banner, Per-IP Verdicts, and 422 Registration Check
- **Status**: Completed
- **Skills used**: `kinetic-editorial-frontend` (Mode 2), `fixing-accessibility`, `react-patterns`, `vitest-skill`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/components/AttackLabPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/AttackLabPanel.tsx):
    - Replaced the in-flight check guard with a monotonic `checkSeqRef` request sequence so rapid preset clicks never drop requests, and ran an initial dry-run check for `http://169.254.169.254/latest/meta-data` on mount so the effective policy (`allow_private_targets`) and verdict render immediately.
    - Rendered all 10 required attack presets from `docs/MILESTONE_3.md` (`localhost`, `127.0.0.1`, `169.254.169.254`, `http://2130706433`, `[::1]`, `[::ffff:127.0.0.1]`, `10.0.0.1`, `100.64.0.1`, `user:pass@host`, `port 22`) with `aria-pressed` state plus a `Public HTTPS example` preset for side-by-side allowed/blocked comparison.
    - Displayed effective policy (`allow_private_targets: true | false` with plain-language policy summary) in both the header and the Per-IP Verdicts section.
    - Upgraded main SSRF verdicts, per-resolved-IP rows, and `"Try to register anyway"` HTTP 422 / 201 outcomes with high-contrast red/green styling, `border-l-4` accents, and explicit non-color text pills (`ALLOWED` / `BLOCKED`, `REGISTERED` / `REJECTED`) paired with icons (`ShieldCheck`, `CheckCircle2`, `ShieldBan`) and structured `field: message` 422 validation details.
  - Expanded [frontend/src/components/AttackLabPanel.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/AttackLabPanel.test.tsx) (2 tests covering all 10 attack presets, effective `allow_private_targets` policy display and toggle behavior, per-IP categories & explanations, public HTTPS `ALLOWED` verdict, and `"Try to register anyway"` HTTP 422 details).
- **Assumptions**:
  - Added a `"Public HTTPS example"` button (`https://hooks.example.com/webhook`) alongside the 10 attack presets so both green `ALLOWED` and red `BLOCKED` verdicts are one-click verifiable on the mock.
- **Quality gates**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend test -- --run` -> passed (8 test files, 32/32 tests)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
- **Next task**: Task F5 (ready when sent).


## Task F5: EventSource Client with Backoff Reconnect, Stream Reducer, Polling Fallback, Circuit Toasts, and Blocked/Held Views
- **Status**: Completed
- **Skills used**: `react-patterns`, `typescript-pro`, `vitest-skill`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Created [frontend/src/api/streamReducer.ts](file:///home/dutta/hookrelay/frontend/src/api/streamReducer.ts):
    - Pure `streamReducer` handling `stream/status`, `stream/delivery.updated` (filter-aware upsert/removal + `selectedTarget` sync), `stream/attempt.created` (`liveAttemptTick` increment), `stream/endpoint.circuit` (mirrored `paused`/`degraded`/`active` status, `selectedTarget` sync, and circuit open/close `CircuitToastNotice` transitions), `stream/event.created` (deduplicated prepend), `stream/resync` (`resyncSeq` trigger), and console snapshot/mutation actions.
  - Updated [frontend/src/api/client.ts](file:///home/dutta/hookrelay/frontend/src/api/client.ts):
    - Added `computeStreamReconnectDelayMs` (`1s -> 2s -> 4s -> ... -> 30s` exponential backoff) and `connectStreamWithBackoff` powering `apiClient.subscribeStream`, closing failed `EventSource` instances, scheduling backoff reconnects, and firing `onResync` upon reconnecting after a drop as well as on explicit `resync` events.
  - Updated [frontend/src/App.tsx](file:///home/dutta/hookrelay/frontend/src/App.tsx) and [frontend/src/components/CenterStreamPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/CenterStreamPanel.tsx):
    - Wired `useReducer(streamReducer, INITIAL_STREAM_STATE)` in `App.tsx`, emitted circuit open/close toasts cleanly via `useEffect`, triggered background refetch on `resync`, enabled polling fallback whenever `sseStatus !== 'connected'` (`2000ms` when in flight, `5000ms` when idle), cached `error_detail` for visible `blocked` deliveries, and updated the `"Live"` / `"Polling 2s"` / `"Reconnecting"` indicator styling.
  - Updated [frontend/src/components/DeliveriesTableView.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveriesTableView.tsx), [frontend/src/components/DeliveryTimelineWaterfall.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveryTimelineWaterfall.tsx), and [frontend/src/components/RightInspectorPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/RightInspectorPanel.tsx):
    - Updated `"blocked"` rows and timeline banners to explicitly show `"not retried"` and surface `error_detail` in the table, timeline attempt bars, terminal banner, and accessible text alternative.
    - Updated `"held: circuit open until X"` displays in the table, timeline, and inspector drawer with live 1-second countdowns from `endpoint.circuit.open_until`.
  - Added [frontend/src/api/streamReducer.test.ts](file:///home/dutta/hookrelay/frontend/src/api/streamReducer.test.ts) (5 tests covering all stream reducer actions and exponential backoff `EventSource` reconnect + `resync`) and expanded [frontend/src/components/DeliveriesTableView.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveriesTableView.test.tsx) and [frontend/src/components/DeliveryTimelineWaterfall.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveryTimelineWaterfall.test.tsx).
- **Assumptions**:
  - `App.tsx` lazily fetches `GET /v1/deliveries/{id}/attempts` once per visible `blocked` delivery (cached in memory) so `DeliveriesTableView` can show `error_detail` inline without requiring a backend schema change on `DeliveryResponse`.
- **Quality gates**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend test -- --run` -> passed (9 test files, 39/39 tests)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
- **Next task**: Task F6 (ready when sent).


## Task F6: Receiver Signature Verification (`tools/receiver`) and Lab Panel Signing Controls
- **Status**: Completed
- **Skills used**: `rust-pro`, `react-patterns`, `vitest-skill`, `fixing-accessibility`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [tools/receiver/src/main.rs](file:///home/dutta/hookrelay/tools/receiver/src/main.rs) and [tools/receiver/README.md](file:///home/dutta/hookrelay/tools/receiver/README.md):
    - Replaced `(now_unix.saturating_sub(ts)).abs()` with `now_unix.abs_diff(ts)` in `verify_standard_webhook_signature` to prevent `i64::MIN.abs()` overflow panics while enforcing the 300s inclusive tolerance window, multi-signature space-separated verification, and unknown version skipping (`v2a,...`).
    - Added unit & router tests verifying the official Standard Webhooks spec vector, ±300s/±301s tolerance boundaries, extreme timestamp overflow safety, `reject_invalid: false` logging `signature_valid: false` with `200`, `signing_secret: null` logging `signature_valid: null`, and `reject_invalid: true` returning `401`.
  - Updated [frontend/src/components/LabPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/LabPanel.tsx):
    - Added `"Use this endpoint's secret"` helper (retaining session-created secrets per receiver URL), `signing_secret` input, and `reject_invalid` checkbox toggle.
    - Upgraded the received requests log to an accessible semantic `<table>` with an explicit `signature_valid` column displaying `true (valid)`, `false (invalid)`, or `null`, alongside HTTP status, attempt/ID metadata, formatted payload body, and expandable headers.
  - Added [frontend/src/components/LabPanel.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/LabPanel.test.tsx) verifying endpoint creation, `"Use this endpoint's secret"`, `reject_invalid` toggle, and `signature_valid` column badges against the mock.
- **Assumptions**:
  - Lab session-created secrets (`sessionSecretsByUrl`) remain available in Lab component state during the session so switching receiver presets does not lose `"Use this endpoint's secret"` before applying it to receiver config.
- **Quality gates**:
  - `cargo fmt --check --manifest-path tools/receiver/Cargo.toml` -> passed (exit 0)
  - `cargo clippy --offline --manifest-path tools/receiver/Cargo.toml --all-targets -- -D warnings` -> passed (0 warnings)
  - `cargo test --offline --manifest-path tools/receiver/Cargo.toml` -> passed (10/10 tests)
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend test -- --run` -> passed (10 test files, 40/40 tests)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
- **Next task**: Task F7 (ready when sent).


## Task F7: CI Workflow, README Quickstart, `docs/DEMO_M3.md`, and Live M3 E2E Walkthrough (`VITE_USE_MOCK=false`)
- **Status**: Completed
- **Skills used**: `github-actions`, `lint-and-validate`, `systematic-debugging`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [.github/workflows/ci.yml](file:///home/dutta/hookrelay/.github/workflows/ci.yml): added `node scripts/verify_standard_webhooks.mjs` to the `frontend` CI job alongside `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` (matching `backend` Postgres 16 + Redis 7 and `tools/receiver` Rust gates).
  - Updated [README.md](file:///home/dutta/hookrelay/README.md): added fast circuit-breaker + retry demo flags (`ALLOW_PRIVATE_TARGETS=true`, `CB_FAILURE_THRESHOLD=5`, `CB_OPEN_SECS=10`, `RETRY_SCHEDULE_SECS=2,2,2,2,2,2,2`), updated the **Demo Outline** to feature [docs/DEMO_M3.md](file:///home/dutta/hookrelay/docs/DEMO_M3.md) alongside [docs/DEMO.md](file:///home/dutta/hookrelay/docs/DEMO.md).
  - Created [docs/DEMO_M3.md](file:///home/dutta/hookrelay/docs/DEMO_M3.md): full 4-part Milestone 3 walkthrough covering pre-flight setup (`VITE_USE_MOCK=false`), signing & zero-downtime secret rotation (dual-signature headers + Verify Playground + Node/Python/Go snippets), circuit breaker trip/held-delivery/half-open recovery + manual reset, Attack Lab walkthrough (10 presets + `allow_private_targets` + HTTP 422), and DNS rebinding single-resolve pinning explanation.
  - Walked the live stack (`backend` `:8080`, `tools/receiver` `:9000`, `postgres:16-alpine`, `redis:7`, `VITE_USE_MOCK=false` on `:5173`) via both an end-to-end API walkthrough script and headless Firefox WebDriver BiDi:
    - **Bug found & fixed in [frontend/vite.config.ts](file:///home/dutta/hookrelay/frontend/vite.config.ts)**: Vite's `/v1` proxy buffered `/v1/stream` until the backend's first SSE chunk (up to 15s keepalive), leaving `EventSource` in `CONNECTING` (`Polling 2s`) on initial page load. Added a `proxyRes` hook for `text/event-stream` that flushes headers and an initial `: connected\n\n` SSE comment so `EventSource.onopen` fires immediately and the `"Live"` indicator connects in `< 5ms`.
    - Verified signed delivery (`200`, `signature_valid=true`), secret rotation overlap (`2` space-separated `v1` signatures verifying against the new secret), circuit breaker trip (`paused`/`open`), held delivery (`pending`, `0` attempts), half-open recovery (`active`/`closed` + held delivery `succeeded`), Attack Lab (`169.254.169.254` blocked + `HTTP 422`), and headless Firefox console rendering (`API Healthy`, `Redis up`, `Live`, Endpoints detail, Verify Playground, Attack Lab, Lab) with `0` JS errors and `0` unexpected console errors.
- **CONTRACT REQUEST (Backend M3 SSE)**:
  - In `backend/src/routes.rs` (`stream_events`), `GET /v1/stream` currently sends `: keepalive` only every 15 seconds (`KeepAlive::new().interval(Duration::from_secs(15))`). When a browser connects directly to `:8080` (or through a proxy without synthetic chunk injection) during idle periods, Firefox `EventSource` keeps `readyState === 0` (`CONNECTING`) until the first body byte arrives. Requesting AGY-1 to emit an initial SSE comment (e.g. `: connected\n\n` or `stream::once(Ok(Event::default().comment("connected")))`) immediately on `/v1/stream` connect so `EventSource.onopen` fires immediately in all environments.
- **Assumptions**:
  - Added the `: connected\n\n` flush in `frontend/vite.config.ts` so `VITE_USE_MOCK=false npm run dev` works immediately while awaiting the backend initial-comment contract refinement.
- **Quality gates**:
  - `node scripts/verify_standard_webhooks.mjs` -> passed (`[ok] Spec vector matches: v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=`)
  - `frontend`: `npm run lint` -> passed (0 errors, 0 warnings); `npm run typecheck` -> passed; `npm test` -> passed (10 test files, 40/40 tests); `npm run build` -> passed
  - `tools/receiver`: `cargo fmt --check` -> passed; `cargo clippy --offline --all-targets -- -D warnings` -> passed; `cargo test --offline` -> passed (10/10 tests)
  - `backend`: `cargo fmt --check` -> passed; `cargo clippy --offline --all-targets -- -D warnings` -> passed; `DATABASE_URL=postgres://hookrelay:hookrelay@localhost:5432/hookrelay REDIS_URL=redis://localhost:6379 cargo test --offline` -> passed (91/91 tests: 54 unit + 37 integration)
  - Live `VITE_USE_MOCK=false` E2E + headless Firefox walkthrough -> passed (`Live` SSE, signing, rotation, circuit trip/hold/recovery, Attack Lab + 422, Lab receiver)
- **Next task**: Backlog (UI polish, mobile layout, empty states) or Milestone 3 sign-off.


### Task F7 Backlog Polish & `scripts/smoke_m3.sh` Verification
- **Status**: Completed
- **Skills used**: `kinetic-editorial-frontend` (Mode 2), `lint-and-validate`, `verification-before-completion`
- **Summary**:
  - Updated [README.md](file:///home/dutta/hookrelay/README.md) and [docs/DEMO_M3.md](file:///home/dutta/hookrelay/docs/DEMO_M3.md) to document `./scripts/smoke_m3.sh --spawn-backend`.
  - **Backlog polish** (`UI polish, mobile layout, empty states`):
    - Switched root app shell in [frontend/src/App.tsx](file:///home/dutta/hookrelay/frontend/src/App.tsx) from `min-h-screen`/`lg:h-screen` to `min-h-dvh`/`lg:h-dvh` to avoid mobile viewport address-bar clipping.
    - Made the Attack Lab URL input (`#attack-lab-url`) in [frontend/src/components/AttackLabPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/AttackLabPanel.tsx) full-width on narrow mobile screens (`w-full min-w-0 sm:w-auto sm:min-w-64 sm:flex-1`).
    - Added explicit empty states in [frontend/src/components/LeftNavPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/LeftNavPanel.tsx) (`"No endpoints registered yet."`) and [frontend/src/components/DeliveriesTableView.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveriesTableView.tsx) (`"No blocked deliveries"` with SSRF terminal explanation).
- **Quality gates**:
  - `./scripts/smoke_m3.sh --spawn-backend` -> passed (`[smoke_m3] PASS: All Milestone 3 smoke checks succeeded!`)
  - `frontend`: `npm run lint` -> passed (0 errors, 0 warnings); `npm run typecheck` -> passed; `npm test -- --run` -> passed (10 test files, 40/40 tests); `npm run build` -> passed
  - GitHub Actions CI (`20c8af4`) -> `completed` (`success`, run ID `47707975382`).

---

## M3 Verifier Fix: Propagate Upstream SSE Close in Vite Dev Proxy

- **Status**: Completed
- **Skills used**: `surgical-patch`, `lint-and-validate`, `verification-before-completion`
- **Summary**:
  - Updated [frontend/vite.config.ts](file:///home/dutta/hookrelay/frontend/vite.config.ts) to attach `proxyRes.on('close', ...)` on `text/event-stream` responses so abrupt backend restarts/crashes close the proxied SSE response immediately, firing `EventSource.onerror` and activating `Reconnecting` / polling fallback.
- **Quality gates**:
  - `npm --prefix frontend run lint` -> passed
  - `npm --prefix frontend run typecheck` -> passed
  - `npm --prefix frontend test -- --run` -> passed (10 test files, 40/40 tests)
  - `npm --prefix frontend run build` -> passed.


---

## Milestone 4: Console Auth, Fetch SSE, Containers, Observability, Benchmarks & CI (Frontend & Tooling)

- **Status**: Complete
- **Anti-Skills SHA**: `518d844842614ce6f033bceb02f78e29712a9b41`
- **Skills used**: `kinetic-editorial-frontend`, `docker-expert`, `rust-pro`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added (`tools/bench`)**:
  - `chrono@0.4.45`: RFC3339 timestamps for benchmark JSON/Markdown reports.
  - `reqwest@0.13.5` (`rustls,json`): concurrent HTTP benchmark driver against `/v1/events`, `/v1/deliveries`, and `/r/*`.
  - `serde@1.0.229`, `serde_json@1.0.157`: JSON/Markdown report serialization and API response parsing.
  - `tokio@1.54.1` (`full`): async multi-run semaphore load generator.
  - `uuid@1.29.3` (`v4`): unique event types and receiver names per benchmark run.
- **Assumptions**:
  - API keys are kept in `window.sessionStorage` (documented in `frontend/src/api/authStorage.ts`) rather than `localStorage` so credentials expire when the browser tab/session closes; nginx applies strict CSP and security headers.
  - Vite dev/Vitest mock mode auto-populates a mock session unless explicitly signed out via Logout so standalone UI development and M1–M3 regression tests run smoothly while still verifying `GET /v1/me`, Login, Logout, and API Keys management.
- **Summary**:
  - Replaced `EventSource` in live mode with `createFetchEventSource()` in `frontend/src/api/client.ts` streaming `/v1/stream` with `Authorization: Bearer` headers and exponential backoff reconnect.
  - Added `LoginScreen`, tenant header badge, `/docs/` link, Logout action, `ApiKeysPanel` (one-time key creation banner + `409 last_key` handling), `401` session redirect, and `429` toast notifications.
  - Built non-root `frontend/Dockerfile` (`nginx:1.27-alpine` + `nginx.conf`), `tools/receiver/Dockerfile`, Prometheus + Grafana provisioning under `deploy/`, `tools/bench/` CLI, `docs/BENCHMARKS.md` (with verbatim measured outputs: 4,434.0 req/s ingest median, 694.6 del/s E2E median, 0 lost deliveries across 3 chaos runs), `docs/DEMO_M4.md`, `LICENSE`, updated `README.md`, and expanded `.github/workflows/ci.yml` (`bench`, `docker`, `cargo audit`, `npm audit`).
- **Verification**:
  - `frontend`: `npm run lint`, `npm run typecheck`, `npm test -- --run` (11 files, 43/43 tests), `npm run build` -> all passed.
  - `tools/receiver`: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` (10/10 passed) -> all passed.
  - `tools/bench`: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` (1/1 passed), real 3-run execution -> passed.

---

### M4 Anti-Skills Re-Check & Scope Alignment (AGY-2)
- **Git state observed**: `git pull --rebase origin main` succeeded (`Already up to date` at `0ad98da`). `docs/MILESTONE_4.md` is not present on disk; `origin/main` already contains initial M4 commits (`7b50f39` backend/infra, `0ad98da` frontend/tooling).
- **Anti-Skills path check**: `/home/dutta/agent-skills/Anti-Skills` is not present on disk in this workspace; global Anti-Skills packs are installed under `/home/dutta/.gemini/config/plugins/skills-*/` and `/home/dutta/.gemini/config/skills/` (referenced against logged SHA `518d844842614ce6f033bceb02f78e29712a9b41`).
- **Applicable Anti-Skills for M4**:
  - **Frontend Auth UX & Security**: `kinetic-editorial-frontend` (Mode 2 dashboard craft), `design-ux` (heuristics & error recovery), `api-security-best-practices` (`sessionStorage` token hygiene, `Authorization: Bearer` headers, `401`/`409`/`429` handling, strict CSP), `react-patterns`, `vitest-skill`.
  - **Docker & Containers**: `docker-expert`, `container-security-hardening` (multi-stage builds, non-root `nginx` user, healthchecks, `.dockerignore`, reverse proxy SSE flush + CSP headers).
  - **Benchmarking & Load Testing**: `rust-pro`, `k6-load-testing` / `performance-optimization` (concurrency-bounded async load generation, percentile latency calculation, multi-run medians, invariants under chaos failure).
  - **Documentation & CI**: `documentation`, `readme`, `github-actions-advanced` (reproducible benchmark reports, Compose quickstart, Demo M4 runbook, `bench` + `docker` + audit CI jobs).
  - **Lifecycle**: `concise-planning`, `lint-and-validate`, `verification-before-completion`.
- **Status**: Baseline verified; ready for Task J1 when sent.

---

## Task J1: Bearer Auth, `hrk_mock_` Mock Enforcement, `RateLimit-*` / `401` / `429` / `409 last_key`, and `fetch()` SSE Client
- **Status**: Completed
- **Skills used**: `api-security-best-practices`, `design-ux`, `react-patterns`, `vitest-skill`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/api/types.ts](file:///home/dutta/hookrelay/frontend/src/api/types.ts): added `RateLimitInfoSchema` / `RateLimitInfo` and attached optional `rateLimit` metadata to `ApiHttpError` alongside `retryAfterSecs`, `MeResponseSchema`, `ApiKeyRecordSchema`, `CreateApiKeyRequestSchema`/`CreateApiKeyResponseSchema`, `ApiKeyListResponseSchema`, and `unauthorized` / `rate_limit_exceeded` / `last_key` error codes.
  - Updated [frontend/src/api/authStorage.ts](file:///home/dutta/hookrelay/frontend/src/api/authStorage.ts) & [frontend/src/components/LoginScreen.tsx](file:///home/dutta/hookrelay/frontend/src/components/LoginScreen.tsx): aligned `MOCK_DEFAULT_API_KEY` (`hrk_mock_...`) so all default and mock-created keys strictly start with `hrk_mock_`.
  - Updated [frontend/src/api/mock.ts](file:///home/dutta/hookrelay/frontend/src/api/mock.ts): added `assertMockAuthAndRateLimit` enforcing `hrk_mock_` bearer tokens (and non-revoked keys) across `/v1/*` requests (`401 unauthorized` otherwise), `hrk_mock_` prefix generation in `createApiKey`, `409 last_key` guard on `revokeApiKey`, and `setMockRateLimitConfig` / `getMockRateLimitInfo` for `RateLimit-*` and `429` + `Retry-After` simulation.
  - Updated [frontend/src/api/client.ts](file:///home/dutta/hookrelay/frontend/src/api/client.ts) & [frontend/src/components/CenterStreamPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/CenterStreamPanel.tsx): added `parseRetryAfterHeader`, `parseRateLimitHeaders`, `onRateLimitUpdate` / `apiClient.getLastRateLimit()`, unified `runMockRequest` auth/401/429/rate-limit hook dispatch across all `/v1/*` methods, and `createFetchEventSource` `RateLimit-*` + `429` (`Retry-After`) + `401` handling alongside `Authorization: Bearer` streaming, exponential backoff reconnect, polling fallback, and `resync`.
  - Expanded [frontend/src/api/m4AuthAndStream.test.tsx](file:///home/dutta/hookrelay/frontend/src/api/m4AuthAndStream.test.tsx) (8 tests covering `hrk_mock_` enforcement, `401`, `429` + `Retry-After`, `RateLimit-*` header parsing, live `fetch()` bearer auth + `409 last_key`, `fetch()` SSE streaming + `401`/`429`/backoff reconnect/`resync`, and full Console Logout -> invalid key `401` -> `hrk_mock_` Login -> API Keys flow).
- **Assumptions**:
  - `assertMockAuthAndRateLimit` accepts any non-revoked bearer token starting with `hrk_mock_` (including `MOCK_DEFAULT_API_KEY`, keys created via `POST /v1/api-keys`, and ad-hoc test keys like `hrk_mock_custom`) while rejecting all other keys with HTTP `401`.
- **Quality gates**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend test -- --run` -> passed (11 test files, 48/48 tests)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
- **Next task**: Ready for Task J2 when sent.

## Task J2: Login Screen, Header Tenant/Logout/Docs, Global 401/429 Handling, and Keyboard-Accessible API Keys Panel
- **Status**: Completed
- **Skills used**: `api-security-best-practices`, `design-ux`, `accessibility`, `vitest-skill`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [frontend/src/components/LoginScreen.tsx](file:///home/dutta/hookrelay/frontend/src/components/LoginScreen.tsx): added `/docs/` header link, accessible `:focus-visible` outlines (removed `focus:outline-none`), `aria-invalid`/`aria-describedby` wiring, `aria-pressed` on the show/hide key button, and unified `runLogin` loading/error handling for both form submission and the `Use Mock Demo Key` button.
  - Updated [frontend/src/components/ConfirmDialog.tsx](file:///home/dutta/hookrelay/frontend/src/components/ConfirmDialog.tsx): added `Tab`/`Shift+Tab` focus trapping, capture-phase `Escape` handling, and focus restoration to the triggering control on close.
  - Updated [frontend/src/components/ApiKeysPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/ApiKeysPanel.tsx): added explicit `Revoked` timestamp column (`<time>` / `—`) alongside `Prefix`, `Created`, `Last Used`, and `Status`; added inline `role="alert"` validation on blank key names, readonly select-on-focus one-time secret display + `Copy` button with `aria-live="polite"` feedback, unique `Revoke {name}` labels, and an inline dismissible plain-language `409 last_key` alert alongside the warning toast.
  - Updated [frontend/src/components/LeftNavPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/LeftNavPanel.tsx) & [frontend/src/App.tsx](file:///home/dutta/hookrelay/frontend/src/App.tsx): ensured `>= 24px` target sizes on header `Docs` (`/docs/`) and `Logout` controls and surfaced `"Session expired or API key was revoked."` when a stored `sessionStorage` key fails initial `/v1/me` validation with `401`.
  - Updated [README.md](file:///home/dutta/hookrelay/README.md): documented `sessionStorage`-only auth key storage and its XSS tradeoff alongside nginx CSP and safe rendering mitigations (matching the code comment in [frontend/src/api/authStorage.ts](file:///home/dutta/hookrelay/frontend/src/api/authStorage.ts)).
  - Expanded [frontend/src/api/m4AuthAndStream.test.tsx](file:///home/dutta/hookrelay/frontend/src/api/m4AuthAndStream.test.tsx): added 3 UI integration tests covering Login validation & `sessionStorage`-only persistence, `/docs/` link, global `401` redirect, `429` toast with retry countdown, and keyboard-accessible API key creation/copy/`Escape`-revoke/`409 last_key` behavior.
- **Assumptions**:
  - Kept one `Logout` button and one tenant name badge in `LeftNavPanel` (while exposing `/docs/` on both `LoginScreen` and `LeftNavPanel`) so role/text queries remain unambiguous across desktop and mobile layouts.
- **Quality gates**:
  - `npm --prefix frontend run lint` -> passed (0 errors, 0 warnings)
  - `npm --prefix frontend run typecheck` -> passed (`tsc --noEmit` exit 0)
  - `npm --prefix frontend test -- --run` -> passed (11 test files, 51/51 tests)
  - `npm --prefix frontend run build` -> passed (`vite build` exit 0)
- **Next task**: Ready for Task J3 when sent.

## Task J3: Frontend/Receiver Dockerfiles, SSE-Safe Nginx Proxy, Prometheus/Grafana Provisioning, and MIT License
- **Status**: Completed
- **Skills used**: `docker-expert`, `container-security-hardening`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Verified and updated [frontend/Dockerfile](file:///home/dutta/hookrelay/frontend/Dockerfile) (`node:22-alpine` multi-stage build -> `nginx:1.27-alpine`, non-root `USER nginx` (`uid=101`), PID moved to `/tmp/nginx.pid`, stripped root-only `user` directive so nginx starts cleanly without warnings) and [frontend/nginx.conf](file:///home/dutta/hookrelay/frontend/nginx.conf):
    - Proxies `/v1/stream`, `/v1`, `/healthz`, `/docs`, and `/openapi.json` to `http://backend:8080`.
    - Configured deferred upstream DNS resolution (`resolver 127.0.0.11 valid=30s ipv6=off; set $backend_upstream http://backend:8080;`) so the frontend container boots cleanly standalone without failing at startup when `backend` is absent while dynamically resolving `backend:8080` on Docker networks.
    - Configured `/v1/stream` with `proxy_buffering off`, `proxy_cache off`, `proxy_http_version 1.1`, `proxy_set_header Connection ""`, `chunked_transfer_encoding on`, `proxy_read_timeout 3600s`, `Cache-Control: no-cache`, and `X-Accel-Buffering: no`.
  - Verified [tools/receiver/Dockerfile](file:///home/dutta/hookrelay/tools/receiver/Dockerfile) (`rust:1-bookworm` builder -> `debian:bookworm-slim` runtime, non-root `USER receiver` `uid=10002`).
  - Verified [deploy/prometheus.yml](file:///home/dutta/hookrelay/deploy/prometheus.yml), [deploy/grafana/provisioning/datasources/prometheus.yml](file:///home/dutta/hookrelay/deploy/grafana/provisioning/datasources/prometheus.yml), [deploy/grafana/provisioning/dashboards/dashboards.yml](file:///home/dutta/hookrelay/deploy/grafana/provisioning/dashboards/dashboards.yml), and updated [deploy/grafana/dashboards/hookrelay.json](file:///home/dutta/hookrelay/deploy/grafana/dashboards/hookrelay.json) (added explicit `hookrelay_rate_limited_total` count series alongside `rate(hookrelay_rate_limited_total[1m])` and verified all metrics match `backend/src/services/metrics.rs`: `hookrelay_http_requests_total`, `hookrelay_http_request_duration_seconds_bucket`, `hookrelay_delivery_attempts_total`, `hookrelay_delivery_attempt_duration_seconds_bucket`, `hookrelay_deliveries`, `hookrelay_oldest_pending_age_seconds`, `hookrelay_circuits_open`, `hookrelay_worker_in_flight`, `hookrelay_sse_clients`, `hookrelay_rate_limited_total`, `hookrelay_redis_errors_total`).
  - Verified MIT [LICENSE](file:///home/dutta/hookrelay/LICENSE).
- **Real Docker Build & Run Summary**:
  - `docker build -t hookrelay-frontend:j3 ./frontend` -> built cleanly (`16/16` steps, `75.3MB`, `uid=101(nginx)`).
  - `docker build -t hookrelay-receiver:j3 ./tools/receiver` -> built cleanly (`17/17` steps, `141MB`, `uid=10002(receiver)`).
  - Runtime checks: `nginx -t` passed; `GET http://127.0.0.1:18080/` returned `HTTP/1.1 200 OK` with `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Content-Security-Policy`; bridge-network proxy check to `backend:8080` returned `Cache-Control: no-cache` and `X-Accel-Buffering: no` on `/v1/stream`; receiver returned `{"status":"ok"}` on `/ok` and recorded it on `/received`.
- **Assumptions**:
  - Used Docker embedded DNS `127.0.0.11` with variable-based `proxy_pass $backend_upstream` in `frontend/nginx.conf` so standalone `docker run` does not crash at startup with `host not found in upstream "backend"` while Docker Compose resolves `backend:8080` at request time.
- **Quality gates**:
  - `python3` JSON/YAML validation (`deploy/prometheus.yml`, `deploy/grafana/**`) -> passed
  - `frontend`: `npm run lint` -> passed; `npm run typecheck` -> passed; `npm test -- --run` -> passed (11 files, 51/51 tests); `npm run build` -> passed
  - `tools/receiver`: `cargo fmt --check` -> passed; `cargo clippy --offline --all-targets -- -D warnings` -> passed; `cargo test --offline` -> passed (10/10 tests)
- **Next task**: Ready for Task J4 when sent.

## Task J4: `tools/bench` Crate (In-Process Phase 2 Receiver, Env/Flag Config, Unit Tests, README, and Local Dry Run)
- **Status**: Completed
- **Skills used**: `rust-pro`, `test-driven-development`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [tools/bench/src/main.rs](file:///home/dutta/hookrelay/tools/bench/src/main.rs):
    - Added `start_in_process_counting_receiver` (HTTP/1.1 keep-alive + `Content-Length` + chunked transfer encoding over `tokio::net::TcpListener`) so **Phase 2 (End-to-End Delivery)** registers an endpoint against the in-process counting receiver (`BENCH_INPROCESS_BIND` default `127.0.0.1:0`, `BENCH_INPROCESS_HOST` default `localhost`) and verifies both in-process hit counts and `GET /v1/deliveries` terminal counts.
    - Kept **Phase 1 (Ingest)** (`p50`/`p95`/`p99` ms + `req/s`) and **Phase 3 (Chaos 30% fail)** via `tools/receiver` with extracted `evaluate_chaos_invariant` zero-loss checking (`succeeded + dead + blocked == expected_events && in_flight == 0`), 3-run median aggregation, hardware/OS/CPU/RAM/rustc/git commit capture, and JSON + Markdown outputs.
    - Added full environment + CLI flag configuration (`parse_args_from`) supporting `BASE_URL` (`--base-url`), `BENCH_API_KEY` (`--api-key`), `RECEIVER_URL`, `TARGET_URL`, `BENCH_INPROCESS_BIND`, `BENCH_INPROCESS_HOST`, `CONCURRENCY` (`--concurrency`), `INGEST_REQUESTS` (`--ingest-requests`), `E2E_EVENTS` (`--e2e-events`), `CHAOS_EVENTS` (`--chaos-events`), `BENCH_RUNS` (`--runs`), `BENCH_JSON_OUT` (`--json-out`), and `BENCH_MD_OUT` (`--md-out`).
    - Added 5 unit tests covering empty/single/odd/even statistics (`median_of`, `percentile_ms`), `evaluate_chaos_invariant` (pass, lost, in-flight, overflow), env/CLI parsing & override precedence, concurrent keep-alive in-process counting receiver verification, and Markdown report rendering.
  - Created [tools/bench/README.md](file:///home/dutta/hookrelay/tools/bench/README.md) documenting the 3 phases, zero-loss invariant, env/flag configuration, quality gates, and the SSRF requirement (`SSRF_ALLOW_HOSTS=localhost` or `ALLOW_PRIVATE_TARGETS=true` locally).
- **Assumptions**:
  - Defaulted the Phase 2 in-process target URL host to `localhost` (`http://localhost:<port>/hook`) so local backend runs work with either `SSRF_ALLOW_HOSTS=localhost` or `ALLOW_PRIVATE_TARGETS=true` (while remaining overridable via `BENCH_INPROCESS_HOST`).
- **Quality gates & dry run**:
  - `cargo fmt --check --manifest-path tools/bench/Cargo.toml` -> passed (exit 0)
  - `cargo clippy --offline --manifest-path tools/bench/Cargo.toml --all-targets -- -D warnings` -> passed (0 warnings)
  - `cargo test --offline --manifest-path tools/bench/Cargo.toml` -> passed (5/5 tests)
  - Local 3-run dry run (`BASE_URL=http://127.0.0.1:8080 CONCURRENCY=8 INGEST_REQUESTS=30 E2E_EVENTS=15 CHAOS_EVENTS=15 --runs 3` against `postgres:16-alpine`, `redis:7`, `backend` with `SSRF_ALLOW_HOSTS=localhost`, and `tools/receiver`) -> passed (Phase 1 median `777.4 req/s`, Phase 2 median `110.5 deliveries/s` with `[15, 15, 15]` in-process hits, Phase 3 median `3.55 s` with `0` lost and `all_chaos_invariants_passed: true`, JSON + Markdown reports verified).
- **Next task**: Ready for Task J5 when sent.

## Task J5: CI Workflow (`backend`, `frontend`, `receiver`, `bench`, `docker`, Audit Reporting)
- **Status**: Completed
- **Skills used**: `github-actions`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Updated [.github/workflows/ci.yml](file:///home/dutta/hookrelay/.github/workflows/ci.yml):
    - Kept `backend`, `frontend`, `receiver`, and `bench` build/test jobs (none requiring `ALLOW_PRIVATE_TARGETS=true` in CI; `docker-compose.yml` preserves `ALLOW_PRIVATE_TARGETS: "false"` with `SSRF_ALLOW_HOSTS: receiver`).
    - Added `cargo audit` reporting (`continue-on-error: true`) across `backend`, `receiver`, and `bench`, alongside `npm audit --omit=dev` (`continue-on-error: true`) on `frontend`.
    - Updated the `docker` job to explicitly build all Compose images (`docker compose --profile app build`), start the stack (`docker compose --profile app up -d --wait`), create a tenant via the backend CLI (`docker compose exec -T backend /app/hookrelay admin create-tenant --name ci-smoke`), run `./scripts/smoke_m4.sh`, save and upload Compose logs as an artifact (`actions/upload-artifact@v4`) on `failure()`, and always tear down (`docker compose --profile app down -v`).
- **Assumptions**:
  - None of the 5 CI jobs set `ALLOW_PRIVATE_TARGETS=true` because `backend` unit/integration tests manage SSRF config explicitly in test cases and `docker` validates production-default `ALLOW_PRIVATE_TARGETS=false` + `SSRF_ALLOW_HOSTS=receiver`.
- **Quality gates**:
  - `.github/workflows/ci.yml` YAML validation -> passed (`['backend', 'frontend', 'receiver', 'bench', 'docker']`)
  - Local gates (`frontend`, `tools/receiver`, `tools/bench`) -> passed prior to push; GitHub Actions CI run verified green on `main` (run `48062180102`).

## Task J6: Compose Browser Walkthrough, Real Benchmark Report, README & `docs/DEMO_M4.md`, and Backlog Polish
- **Status**: Completed
- **Skills used**: `documentation`, `lint-and-validate`, `verification-before-completion`
- **Dependencies added**: None
- **Summary**:
  - Ran the full Docker Compose `--profile app --profile observability` stack (`postgres:16-alpine`, `redis:7`, `backend`, `receiver`, `frontend`, `prometheus`, `grafana`) and walked the Definition of Done end-to-end in headless Chromium (`http://localhost:3000`):
    - Verified Prometheus (`hookrelay` target UP), Grafana (**HookRelay Operations** dashboard loaded), nginx `/docs/` + OpenAPI `3.1.0`, invalid-key `401` login error, `acme` login via `GET /v1/me` (`sessionStorage` only, `localStorage` empty), `Live` `fetch()` SSE connection, endpoint registration + one-time `whsec_` secret reveal, `Send twice` idempotency (`202` -> `200` + live delivery `succeeded` + `signature_valid=true`), API Keys create/revoke/`409 last_key`, Attack Lab `BLOCKED` verdict, `390x844` mobile zero-overflow across all 8 tabs, and `Logout` -> `beta` tenant isolation (`0` `acme` resources visible, clean empty states) with `0` console/page/5xx errors.
  - Backlog fixes:
    - Updated [frontend/src/components/StatsBar.tsx](file:///home/dutta/hookrelay/frontend/src/components/StatsBar.tsx): spanned `Oldest pending` across 2 columns on mobile/tablet (`col-span-2 sm:col-span-2 lg:col-span-1`) so the 7-card grid has no orphan slot.
    - Updated [frontend/src/components/EventsListView.tsx](file:///home/dutta/hookrelay/frontend/src/components/EventsListView.tsx): included `counts.blocked` in `totalDeliveries`.
  - Ran `tools/bench` (`--ingest-requests 1000 --e2e-events 300 --chaos-events 100 --concurrency 16 --runs 3`) against the Compose stack (`bench-runner` on `hookrelay_default` with `ALLOW_PRIVATE_TARGETS="false"`, `SSRF_ALLOW_HOSTS=receiver,bench-runner`) and recorded the real verbatim output, hardware/software versions, reproduction command, and limitations in [docs/BENCHMARKS.md](file:///home/dutta/hookrelay/docs/BENCHMARKS.md) (Ingest median `7849.6 req/s`, p50/p95/p99 `1.52 / 4.16 / 5.27 ms`; E2E in-process receiver median `1160.9 deliveries/s` with `300/300` hits; Chaos 30% fail `0` lost across all 3 runs).
  - Updated [README.md](file:///home/dutta/hookrelay/README.md) with product summary, the five promises + honest "What Is and Is Not Guaranteed" table (`at-least-once`, no FIFO, no exactly-once), Mermaid architecture diagram, Compose `--profile app` quickstart + CLI tenant creation + login, `--profile observability`, Auth model + `sessionStorage`/XSS tradeoff, and links to `/docs`, [docs/BENCHMARKS.md](file:///home/dutta/hookrelay/docs/BENCHMARKS.md), and [docs/DEMO_M4.md](file:///home/dutta/hookrelay/docs/DEMO_M4.md).
  - Updated [docs/DEMO_M4.md](file:///home/dutta/hookrelay/docs/DEMO_M4.md) with the complete step-by-step Milestone 4 demo script including cross-tenant `404` isolation, UI walkthrough, and `./scripts/smoke_m4.sh`.
- **Assumptions**:
  - Ran `tools/bench` inside a `rust:1-bookworm` container (`bench-runner`) attached to the Compose `hookrelay_default` network so `backend` could reach the Phase 2 in-process counting receiver via `SSRF_ALLOW_HOSTS=receiver,bench-runner` while keeping `ALLOW_PRIVATE_TARGETS="false"`.
- **Quality gates**:
  - `frontend`: `npm run lint` -> passed; `npm run typecheck` -> passed; `npm test -- --run` -> passed (11 files, 51/51 tests); `npm run build` -> passed
  - `node scripts/verify_standard_webhooks.mjs` -> passed
  - `tools/receiver`: `cargo fmt --check` -> passed; `cargo clippy --offline --all-targets -- -D warnings` -> passed; `cargo test --offline` -> passed (10/10 tests)
  - `tools/bench`: `cargo fmt --check` -> passed; `cargo clippy --offline --all-targets -- -D warnings` -> passed; `cargo test --offline` -> passed (5/5 tests)
  - Real Chromium headless Compose browser walkthrough -> passed (`0` console/page/5xx errors).
- **Next task**: Milestone 4 frontend & tooling complete; monitoring final CI run on `main`.


### Task J6 Addendum: Re-Verification Against Latest Backend, Keyboard/Empty-State/Tenant-Reset Polish, and Vitest Expansion
- **Status**: Completed
- **Skills used**: `concise-planning`, `lint-and-validate`, `verification-before-completion`
- **Anti-Skills SHA**: `518d844842614ce6f033bceb02f78e29712a9b41`
- **Dependencies added**: None
- **Summary**:
  - Rebuilt and walked the full Docker Compose `--profile app --profile observability` stack against the updated backend (`H2`–`H6`) in headless Chromium (`http://localhost:3000`, `:8080/docs/`, `:9000`, `:9090`, `:3001`): verified all DoD steps, `390x844` mobile zero-overflow across all 8 tabs, and tenant isolation (`0` console/page/5xx errors).
  - Fixed backlog/UX issues uncovered during verification:
    - [frontend/src/App.tsx](file:///home/dutta/hookrelay/frontend/src/App.tsx) & [frontend/src/components/CenterStreamPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/CenterStreamPanel.tsx): added `"Skip to main content"` link (`#main-content`) and updated `handleLogout` to reset `section`, delivery/endpoint/event filters, `blockedErrorDetails`, and stream lists on logout/tenant switch.
    - [frontend/src/components/DeliveriesTableView.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveriesTableView.tsx) & [frontend/src/components/EventsListView.tsx](file:///home/dutta/hookrelay/frontend/src/components/EventsListView.tsx): guarded `<tr>` `onKeyDown` (`e.target === e.currentTarget`) so keyboard `Enter`/`Space` on child `Replay` / `Filter` buttons activates the button rather than hijacking row selection; added `"Send Event"` CTA to unfiltered empty deliveries and rendered `blocked` count badges in Events.
    - [frontend/src/components/RightInspectorPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/RightInspectorPanel.tsx) & [frontend/src/components/ApiKeysPanel.tsx](file:///home/dutta/hookrelay/frontend/src/components/ApiKeysPanel.tsx): added focus movement on mobile drawer open and focus restoration on close, plus centered empty state & narrower mobile input flex basis (`basis-52`).
  - Expanded Vitest coverage (`16` test files, `61` tests): added [frontend/src/api/validation.test.ts](file:///home/dutta/hookrelay/frontend/src/api/validation.test.ts), [frontend/src/components/StatsBar.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/StatsBar.test.tsx), [frontend/src/components/EventsListView.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/EventsListView.test.tsx), [frontend/src/components/RegisterEndpointForm.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/RegisterEndpointForm.test.tsx), [frontend/src/components/SendEventForm.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/SendEventForm.test.tsx), and keyboard/empty-state/logout tests in [DeliveriesTableView.test.tsx](file:///home/dutta/hookrelay/frontend/src/components/DeliveriesTableView.test.tsx) and [m4AuthAndStream.test.tsx](file:///home/dutta/hookrelay/frontend/src/api/m4AuthAndStream.test.tsx).
  - Re-ran `tools/bench` (`--ingest-requests 1000 --e2e-events 300 --chaos-events 100 --concurrency 16 --runs 3`) against the Compose stack and updated [docs/BENCHMARKS.md](file:///home/dutta/hookrelay/docs/BENCHMARKS.md) with verbatim output (`8281.5 req/s` ingest median, `p50/p95/p99` `1.57 / 4.26 / 5.92 ms`, `834.8 deliveries/s` E2E median, `5.54 s` chaos 30% fail with `0` lost across all 3 runs).
- **Quality gates**:
  - `frontend`: `npm run lint` -> passed; `npm run typecheck` -> passed; `npm test -- --run` -> passed (`16` files, `61/61` tests); `npm run build` -> passed
  - `node scripts/verify_standard_webhooks.mjs` -> passed
  - `tools/receiver`: `cargo fmt --check`, `cargo clippy --offline --all-targets -- -D warnings`, `cargo test --offline` (`10/10`) -> passed
  - `tools/bench`: `cargo fmt --check`, `cargo clippy --offline --all-targets -- -D warnings`, `cargo test --offline` (`5/5`) -> passed
  - Live Compose `./scripts/smoke_m4.sh` & headless Chromium DoD walkthrough -> passed

---

## Task FL-1 (Parts 1–3, 5–6): Architecture, Design Decisions, README, Security, Changelog, and Launch Kit
- **Status**: Completed (awaiting `demo_seed.sh pushed` for Step 4 screenshots)
- **Skills used**: `documentation`, `architecture-decision-records`, `linkedin-post-writer`, `verification-before-completion`
- **Anti-Skills SHA**: `518d844842614ce6f033bceb02f78e29712a9b41` (`/home/dutta/agent-skills/Anti-Skills`)
- **Dependencies added**: None
- **Summary**:
  - Created [docs/ARCHITECTURE.md](file:///home/dutta/hookrelay/docs/ARCHITECTURE.md) with Mermaid diagrams for system overview, event ingest, delivery state machine, claim & lease, circuit breaker, and SSE (`SseHub` limits & nginx proxy settings), grounded in `backend/src/` and `frontend/nginx.conf`.
  - Created [docs/DESIGN_DECISIONS.md](file:///home/dutta/hookrelay/docs/DESIGN_DECISIONS.md) covering PostgreSQL as scheduler, Redis as accelerator, full jitter, Standard Webhooks, and strict tenant scoping, each with alternatives considered and consequences.
  - Updated [README.md](file:///home/dutta/hookrelay/README.md) with CI & MIT license badges, one-sentence pitch, similar-name note, honest "What Is and Is Not Guaranteed" rows (plaintext `endpoint_secrets` at rest, single region, SSE limits), links to docs, and a fresh-clone verified 60-second Docker Compose quickstart.
  - Created [SECURITY.md](file:///home/dutta/hookrelay/SECURITY.md) (GitHub private advisory reporting, supported versions, scope, and explicit statement of no third-party security audit) and [CHANGELOG.md](file:///home/dutta/hookrelay/CHANGELOG.md) (Keep a Changelog `v0.1.0` summarizing M1–M4).
  - Created [docs/LAUNCH/x-thread.md](file:///home/dutta/hookrelay/docs/LAUNCH/x-thread.md) (8 posts, 232–259 chars each), [docs/LAUNCH/linkedin-post.md](file:///home/dutta/hookrelay/docs/LAUNCH/linkedin-post.md), [docs/LAUNCH/video-script.md](file:///home/dutta/hookrelay/docs/LAUNCH/video-script.md) (75s shot list), and [docs/LAUNCH/claims.md](file:///home/dutta/hookrelay/docs/LAUNCH/claims.md) mapping every factual claim to repo tests/source/docs with `{{PLACEHOLDER}}` tokens for `BENCHMARKS.md` numbers.
- **Assumptions**:
  - `docs/MILESTONE_2.md` and `docs/MILESTONE_4.md` are absent from `docs/` (as noted in `docs/progress/agy0.md`); verified behaviors directly from `backend/src/`, `backend/migrations/`, `backend/tests/`, `frontend/nginx.conf`, and `docs/BENCHMARKS.md`.
- **Verification**:
  - Fresh-clone 60s quickstart in `/tmp/hookrelay-fresh-test` (`docker compose --profile app up -d --build --wait`, `curl -sf http://localhost:8080/healthz`, `admin create-tenant --name demo`, `down -v`) -> passed (`{"status":"ok","redis":"up"}`, `api_key=hrk_...`).
  - X post character counts via Python `len()` -> all 8 posts `<= 259` chars (`<= 280`).
  - Banned-phrase grep (`production-grade|blazing|battle-tested|exactly-once`) -> 0 matches for banned superlatives; `exactly-once` appears only to state HookRelay does not guarantee it.
  - Relative markdown link check via Python (`54` links across `9` files) -> `broken=0`.
- **Next task**: Wait for `"demo_seed.sh pushed"` to capture Step 4 screenshots into `docs/images/`.

### Task FL-1 (Part 4): Playwright Screenshots & README Gallery
- **Status**: Completed
- **Skills used**: `playwright-skill`, `verification-before-completion`
- **Dependencies added**: `playwright` (`^1.52.0`) in [tools/screenshots/package.json](file:///home/dutta/hookrelay/tools/screenshots/package.json) for headless Chromium UI screenshot capture against `demo_seed.sh` data.
- **Summary**:
  - Ran `RETRY_SCHEDULE_SECS=1,1,1 CB_FAILURE_THRESHOLD=9 CB_OPEN_SECS=120 WORKER_POLL_MS=200 docker compose --profile app up -d --wait` and `./scripts/demo_seed.sh` (`demo` tenant, `ep_orders`, `ep_fulfillment` retried->succeeded, `ep_legacy` dead, `ep_analytics` circuit=open).
  - Created [tools/screenshots/capture.mjs](file:///home/dutta/hookrelay/tools/screenshots/capture.mjs) and captured all 8 required UI screenshots into `docs/images/` (`01-login.png` through `08-api-keys.png`).
  - Added a **Screenshots** table in [README.md](file:///home/dutta/hookrelay/README.md) referencing the 8 verified PNGs.
- **Verification**:
  - `node tools/screenshots/capture.mjs` -> exited `0`, captured 8 PNGs in `docs/images/`.
  - `README.md` relative link + image check (`20` links) -> `broken=0`.
- **Next task**: Task FL-1 complete.
