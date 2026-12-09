# Spoolhook: Milestone 5 Spec (launch kit, v0.1.0)

Overrides earlier specs where they conflict. Both build agents work in parallel; never wait.
Agents prepare everything; the HUMAN creates tags, releases and posts.

## Goal
Ship v0.1.0 publicly: final name and branding, safe public hosting options, security review,
release automation, honest documentation, and launch content that makes only claims the repo can
back up.

## 1. Rename (user-visible and wire-level; pre-1.0, no external users)
Project name Spoolhook, slug spoolhook. Each agent renames ONLY its owned paths, in parallel.
Mapping both agents implement identically:
- Display name everywhere (UI, README, docs, logs) -> Spoolhook.
- Crate, binary and CLI names, Docker image and compose service/container names -> spoolhook...
- Outgoing headers: hookrelay-delivery-id -> spoolhook-delivery-id, hookrelay-attempt ->
  spoolhook-attempt. User-Agent -> spoolhook/<version>. The standard webhook-id,
  webhook-timestamp and webhook-signature headers do NOT change.
- API key generation prefix hrk_ -> shk_. Key verification must look up by the STORED prefix and
  must not hard-code any prefix, so existing keys keep working.
- Redis channel hookrelay:wake -> spoolhook:wake. Metric names starting hookrelay_ -> spoolhook_
  (the trailing underscore is part of every metric name; the Grafana dashboard and Prometheus
  config update to match).
- Database name, user and password in compose stay unchanged (internal and documented as
  demo-only credentials).
- Historical docs (PROJECT_SPEC.md and MILESTONE_1..4.md) are left as they are, with a banner
  added by AGY-0.
After the rename, grep -ri hookrelay across the repo (excluding historical docs and git history)
must return nothing except intentional mentions (database name, the legacy-key note).

## 2. Safe-by-default public hosting (backend)
2.1 Retention: RETENTION_DAYS (default 0 = keep forever). A background job deletes events,
  deliveries and attempts older than N days in batches (default 1000 per batch, paced), never
  touching non-terminal deliveries (pending, delivering, retrying). Logs a summary; metric
  spoolhook_retention_deleted_total. Document honestly: retention is opt-in and explicit.
2.2 Quotas: tenants gain nullable max_endpoints and max_events_per_day. Env defaults:
  MAX_ENDPOINTS_PER_TENANT (100), MAX_EVENTS_PER_DAY_PER_TENANT (0 = unlimited). Exceeding returns
  429 {"error":{"code":"quota_exceeded","message":"..."}} (not rate_limit_exceeded). Counters are
  exact where cheap (endpoint count) and daily-window for events (Redis or SQL; if Redis is down,
  fall back to SQL or fail open with a warn, and say which in docs).
2.3 Demo mode (DEMO_MODE=false by default; compose never enables it):
  - When false, none of the demo routes exist (404).
  - When true: POST /v1/demo/session (public) creates tenant "demo-<random>" with caps
    DEMO_MAX_ENDPOINTS (3), DEMO_MAX_EVENTS_PER_DAY (500), expires_at = now()+DEMO_TTL_HOURS (24),
    returns 201 {"tenant":{"id","name"},"key":"shk_...","expires_at"}. The key works only until
    expires_at.
  - Abuse controls: DEMO_SESSIONS_PER_IP_HOUR (5), counted in Redis; if Redis is DOWN this route
    FAILS CLOSED (503) because creating tenants is the abuse risk. Client IP comes from the socket
    address, or from X-Forwarded-For only when TRUSTED_PROXY_HOPS (default 0) says how many
    proxies to trust; tests cover spoofed headers when hops=0.
  - Egress lockdown: in demo mode, endpoint URLs are accepted ONLY if their hostname is in
    DEMO_ALLOWED_HOSTS (default = SSRF_ALLOW_HOSTS), enforced at registration AND at send time, in
    addition to all SSRF rules. No delivery to the public internet.
  - Cleanup: expired demo tenants and ALL their data are deleted by the retention job (cascade),
    with a metric.
  - GET /v1/me adds "demo":{"expires_at"} for demo tenants.
  - This is the ONLY unauthenticated tenant-creating route. It does not weaken auth on anything
    else. There is still no env flag that disables auth.
2.4 Hardening: global request body limit (default 1 MB, events keep 256 KB), request timeout,
  security headers on API responses (X-Content-Type-Options: nosniff, Cache-Control: no-store on
  authenticated responses, Referrer-Policy: no-referrer). Add "version" to GET /healthz
  (additive). Review and justify every unwrap/expect in non-test code, replacing those that can
  panic on external input. cargo audit and cargo deny (licenses and advisories) must be clean or
  each exception documented in deny.toml with a reason.
2.5 Backups: scripts/backup.sh (pg_dump to a timestamped file) and scripts/restore.sh, with a
  test that restores into a scratch database and verifies row counts.
2.6 OPTIONAL (stretch, only if the human asks): secrets encryption at rest. If
  SECRETS_ENCRYPTION_KEY (32 bytes, base64) is set, endpoint secrets are stored encrypted with
  AES-256-GCM (random 96-bit nonce, key id stored), a migration encrypts existing rows on startup,
  master key rotation is documented as unsupported in v0.1. If unset, behavior is unchanged and
  docs say secrets are stored in plaintext. Never log the key.

## 3. Public exposure of the test receiver (tools/receiver)
Named receivers: name regex ^[a-z0-9-]{1,64}$, at most 1000 receivers (LRU eviction), request body
cap 256 KB, received log cap 50 per receiver (existing), config values validated. In the hosted
stack the frontend nginx proxies /r/ to the receiver so the browser Lab works; names are random
per demo session.

## 4. Production deployment (docker-compose.prod.yml + deploy/)
- docker-compose.prod.yml overrides/extends the app profile: no published ports for postgres,
  redis, backend, receiver, prometheus or grafana; only Caddy publishes 80 and 443.
- deploy/Caddyfile: automatic HTTPS for a configurable domain, reverse proxy to the frontend
  container, sensible timeouts and SSE-safe settings, security headers.
- deploy/.env.prod.example: every variable with placeholders and comments (DOMAIN, database and
  redis credentials, TRUSTED_PROXY_HOPS=1, DEMO_MODE, caps, RETENTION_DAYS, quotas).
- deploy/README.md: runbook for a plain Linux VPS (firewall allowing only 22/80/443, creating the
  first tenant, enabling the demo, updating, backups and restore, viewing logs). Provider choice
  is the human's; the doc must not state pricing or free-tier terms.
- Console CSP in nginx.conf (default-src 'self'; connect-src 'self'; frame-ancestors 'none') and
  the other security headers.

## 5. Release engineering (agents prepare; HUMAN tags and publishes)
- CHANGELOG.md (Keep a Changelog format) with a v0.1.0 section, SemVer note.
- .github/workflows/release.yml: on a pushed tag v*, build the images (backend, frontend,
  receiver), push to ghcr.io/saswatdutta1310/spoolhook-* with the version tag and latest, generate
  the GitHub Release from the CHANGELOG section, attach checksums. Minimal permissions
  (contents: write, packages: write), actions pinned to full commit SHAs, no secrets besides
  GITHUB_TOKEN.
- .github/dependabot.yml (cargo, npm, docker, github-actions), cargo-deny job in CI.
- SECURITY.md (report via GitHub private vulnerability reporting; supported versions; scope),
  CONTRIBUTING.md, CODE_OF_CONDUCT.md (Contributor Covenant), issue and PR templates.
- README badges: CI, license, latest release.

## 6. Documentation (honest, checkable)
- README: hero (logo, one-sentence pitch, screenshot paths), the five promises, a "What is and is
  not guaranteed" section, 60-second quickstart, architecture overview, links to all docs.
- docs/ARCHITECTURE.md: mermaid diagrams for ingest, the delivery state machine, claim/lease,
  circuit breaker, SSE.
- docs/SECURITY_MODEL.md: threat model and mitigations (SSRF with DNS pinning, signing and
  rotation, tenancy isolation, rate limiting, demo-mode lockdown) AND honest limitations
  (at-least-once, no FIFO, plaintext secrets unless 2.6 enabled, single-region, SSE not
  multi-instance unless implemented, no third-party audit).
- docs/DESIGN_DECISIONS.md: why Postgres is the scheduler, Redis is only an accelerator, full
  jitter, Standard Webhooks, tenant scoping strategy, each with the alternatives considered.
- docs/COMPARISON.md: factual comparison with Svix, Hookdeck and Convoy from their CURRENT public
  docs: each claim links its source URL and an "as of <date>"; anything not verified is marked
  "not verified". No disparagement; say where they are stronger.
- docs/images/: screenshots generated by a deterministic Playwright script (tools/screenshots/)
  against the seeded stack.

## 7. Branding
Original logo (SVG mark + wordmark; light and dark variants), favicon set, 1280x640 social
preview image (generated from SVG by a script), console header branding, one consistent palette.
No copied or trademarked artwork.

## 8. Launch content (drafts in docs/LAUNCH/; the human posts)
- x-thread.md: 7-9 posts, each 280 characters or fewer (include the counts).
- linkedin-post.md: long-form, plain tone.
- show-hn.md: title, first comment.
- deep-dive outlines (3): SSRF and DNS rebinding; retry jitter and the thundering herd; Postgres
  as the scheduler and Redis as an accelerator.
- video-script.md: a 60-90 second shot list tied to the demo scripts (retries and DLQ replay,
  circuit breaker, attack lab, tenant isolation), including on-screen text.
- checklist.md: the release-day steps.
Rules for ALL launch content: every factual claim maps to the repo (cite the test, doc or
BENCHMARKS line in an HTML comment or a claims table); numbers are written as {{PLACEHOLDER}} to
be filled by the human from docs/BENCHMARKS.md; never use "production-grade", never claim
exactly-once, never invent users, stars or testimonials, never disparage competitors.

## 9. Seed and screenshots
scripts/demo_seed.sh (AGY-1) creates a demo tenant with sample endpoints, events, a retried
delivery, a dead delivery and an open circuit, deterministically, for screenshots and demos.

## Definition of Done (M5)
Clean machine: docker compose -f docker-compose.yml -f docker-compose.prod.yml up --build works
locally with Caddy (using localhost), the demo session flow works with DEMO_MODE=true, only 80/443
are published, grep for the old name is clean, all gates and CI are green, cargo audit/deny clean,
backup and restore tested, docs/ARCHITECTURE, SECURITY_MODEL, DESIGN_DECISIONS, COMPARISON exist,
screenshots and logo are in the repo, launch drafts exist with every claim traceable, and
CHANGELOG has v0.1.0. The human has everything needed to tag v0.1.0.
