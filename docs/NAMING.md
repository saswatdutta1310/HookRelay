# Naming Decision Record: Spoolhook

**Date:** 2026-12-09
**Status:** Accepted
**Deciders:** Human project owner (based on availability research by AGY-0)

> **Disclaimer:** This document summarizes technical namespace and web availability checks only. **This is not legal advice** and does not constitute a trademark clearance opinion.

---

## Decision

The project is renamed from **HookRelay** (working title) to **Spoolhook** (slug: `spoolhook`, API key prefix: `shk_`, header prefix: `spoolhook-`, metric prefix: `spoolhook_`).

### Rationale

Across all checked developer registries, container namespaces, GitHub handles/repositories, domains, and web search results (including phonetic and spacing variants such as `spool hook`, `spool-hook`, and `spulehook`), **no software, webhook, API, or package-registry collision was found** for `Spoolhook`:

- **GitHub:** User/org `spoolhook` returned `404`; repository search (`q=spoolhook+in:name`) returned `0` repositories.
- **Package registries:** `crates.io` (`404`), `npm` (`404`), and `PyPI` (`404`) are all clear.
- **Docker Hub:** User/org `spoolhook` returned `404`; repository search returned `0` matches.
- **Domains:** `spoolhook.com`, `spoolhook.dev`, `spoolhook.io`, and `spoolhook.app` all returned `NXDOMAIN` on DNS and `404` on RDAP.
- **Web / software products:** Existing matches refer only to physical hardware (3D-printer filament spool holders, pegboard hooks) or Dutch plumbing fixtures (*spoelhoek*).

---

## Candidates Considered and Rejected

| Candidate | Status | Summary of Findings & Rejection Reason |
| :--- | :--- | :--- |
| **Hookline** | Rejected | Direct collision in the exact webhook delivery/inspection space (`hookline.org`, `tryhookline.dev`, `hookline-cli`). Taken on GitHub (org + 219 repos), `crates.io` (`hookline` v0.1.0), `npm` (`hookline`, `@hookline/mcp`), and all four domains (`.com`, `.dev`, `.io`, `.app`). |
| **Hookharbor** | Rejected | GitHub org (`HookHarbor`) and `.com`/`.io` domains are taken; existing local webhook catcher repo (`ERROR404DTIR/hookharbor`); near-identical `HookHarbour` (`hookharbour.com`) developer cloud-function/webhook platform. |
| **Relaylane** | Rejected | Exact name is actively used by both an OpenAI-compatible LLM API gateway (`relaylanehq.com`) and a freight/carrier SaaS (`relaylane.app`); all four domains (`.com`, `.dev`, `.io`, `.app`) are taken; adjacent `WebhookRelay` / `Hook Relay` brands exist. |
| **Outbound** | Rejected | Taken on GitHub (user + 4,321 repos), `npm`, `PyPI`, Docker Hub (org + 498 search hits), and all four domains (`.com`, `.dev`, `.io`, `.app`), with active API/developer products (`outbound.dev`, `outbound.io`) and severe generic-keyword overlap ("outbound webhooks"). |
| **Tollhook** | Rejected (viable fallback) | Clear on GitHub, `crates.io`, `npm`, `PyPI`, Docker Hub, and `.dev`/`.io`/`.app`, with only `.com` taken; kept as the fallback option in favor of `Spoolhook`, which is also clear on `.com`. |

---

## UNVERIFIED / Human To-Do

1. **`ghcr.io` namespace (`UNVERIFIED`):** `https://api.github.com/users/spoolhook` returned `404`, indicating no active GitHub user or organization owns the handle, but direct unauthenticated token probes to `https://ghcr.io/token?service=ghcr.io&scope=repository:spoolhook/spoolhook:pull` returned HTTP `403`. Check https://github.com/spoolhook and https://github.com/orgs/spoolhook/packages directly before relying on `ghcr.io/spoolhook/*`.
2. **Unauthenticated API checks only:** All registry, GitHub, and RDAP checks used unauthenticated public endpoints at check time (`2026-12-09`) and are snapshots subject to change until claimed.
3. **Trademark search (not performed):** No trademark search was conducted. Before committing publicly to the name, the human must search **India's trademark registry**, **EUIPO**, **WIPO**, and **USPTO** (and obtain legal counsel if needed — **this is not legal advice**).
4. **Account & domain registration (human-only):**
   - Create the GitHub organization `spoolhook` (and rename the repository in GitHub Settings if moving from `HookRelay`).
   - Register the chosen domain(s) (`.com`, `.dev`, `.io`, `.app`).
