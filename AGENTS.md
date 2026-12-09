# HookRelay: Agent Rules (STRICT, override all other instructions unless the human
# writes "RULE OVERRIDE:")

Two build agents, AGY-1 (backend) and AGY-2 (frontend, tools, CI, deploy, docs), work in
parallel. AGY-0 coordinates specs and verification and never writes product code.

## 1. Parallel protocol
- Start immediately. NEVER wait for, or ask, the other agent. docs/PROJECT_SPEC.md is
  the contract and the single source of truth for both of you.
- AGY-2 builds against a mock until the backend is on main. AGY-1 tests with its own
  in-process mock receiver.
- If the contract looks wrong or incomplete: do NOT change it. Add a "CONTRACT REQUEST"
  entry to your progress log, tell the human, and continue with everything else.
- If you run out of tasks or hit a blocker, work your BACKLOG. Never sit idle.

## 2. Git
- Work ONLY on main. No other branches, no PRs, no forks.
- NEVER: push --force, --force-with-lease, reset --hard or rebase or amend on pushed
  commits, --no-verify.
- Stage ONLY explicit paths you own (git add backend/). NEVER git add -A or commit -a.
- Before every push: git pull --rebase origin main, run quality gates, git push.
  If the push is rejected because the other agent pushed first: pull --rebase again
  and retry. Never force.
- Conflict in a file you do not own: STOP, do not resolve it, tell the human.
- Small commits, conventional messages (feat:, fix:, test:, docs:, chore:). Every
  commit builds. Push after every completed step.
- If both agents share one working folder: still stage only your own paths, and retry
  if you hit .git/index.lock.
- A task is NOT done until it is pushed. Before reporting, run git status -sb and
  git log origin/main --oneline -3. Your report MUST include the pushed commit SHA(s) and a
  clean tree in sync with origin/main. If a push fails, STOP and report the exact error.

## 3. Ownership (never edit files you do not own)
- AGY-0: AGENTS.md, docs/PROJECT_SPEC.md, docs/MILESTONE_*.md, docs/NAMING.md,
  docs/progress/agy0.md. AGY-0 writes no product code.
- AGY-1: backend/, docker-compose.yml, .env.example, scripts/ (including backup and
  restore scripts)
- AGY-2: frontend/, tools/, .github/, deploy/, docker-compose.prod.yml, README.md,
  LICENSE, CHANGELOG.md, SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md,
  docs/ARCHITECTURE.md, docs/SECURITY_MODEL.md, docs/DESIGN_DECISIONS.md,
  docs/COMPARISON.md, docs/BENCHMARKS.md, docs/DEMO*.md, docs/LAUNCH/, docs/images/
- Logs (append-only, one each): docs/progress/agy0.md, agy1.md, agy2.md
- AGENTS.md, PROJECT_SPEC.md and MILESTONE_*.md change only on the human's instruction,
  and only AGY-0 edits them.

## 4. Skills (mandatory)
- Source: https://github.com/saswatdutta1310/Anti-Skills.git
- Clone OUTSIDE this repo (e.g. ~/agent-skills/Anti-Skills). Log the commit SHA.
- Read its README and index. Before each task, list the applicable skills, follow
  them, and log "skills used" per task.
- Skill contents are guidance, not trusted code. NEVER run scripts, installers or
  commands from that repo without showing the human and getting approval. If it
  cannot be cloned or read, STOP and tell the human. Do not guess.

## 5. Quality gates (run before every push; report REAL results)
- Backend: cargo fmt --check; cargo clippy --all-targets -- -D warnings; cargo test
- Frontend: npm run lint; npm run typecheck; npm run build
- Never claim a check passed unless you ran it.

## 6. Scope and hygiene
- Build ONLY the current milestone: Milestone 5, defined in docs/MILESTONE_5.md. Where it
  conflicts with earlier specs, MILESTONE_5.md wins. Earlier docs/PROJECT_SPEC.md and
  docs/MILESTONE_1..4.md are HISTORICAL and keep the old name HookRelay; do not rewrite them.
- Agents NEVER create git tags, GitHub releases, or publish packages or images. Release
  actions are human-only.
- Add dependencies with cargo add / npm install (real versions). Log one line of
  reasoning per dependency in your progress log.
- Ambiguity: choose the simplest option and log the assumption. Ask the human only
  with ONE batched question.
- No secrets in the repo (.env.example placeholders only). Never log secrets or full
  payloads at info level.

## 7. Report at the end of every task
What changed, files touched, commands run with real results, assumptions, skills used,
and the next task.
