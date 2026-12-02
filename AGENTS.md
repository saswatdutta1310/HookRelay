# HookRelay: Agent Rules (STRICT, override all other instructions unless the human
# writes "RULE OVERRIDE:")

Two agents work IN PARALLEL: AGY-1 (backend) and AGY-2 (frontend and tooling).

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

## 3. Ownership (never edit files you do not own)
- AGY-1: backend/, docker-compose.yml, .env.example, scripts/
- AGY-2: frontend/, tools/, .github/, README.md
- Logs (append-only, one each): docs/progress/agy1.md, docs/progress/agy2.md
- AGENTS.md and docs/PROJECT_SPEC.md: human-owned. Changes need human approval.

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
- Build ONLY Milestone 1 tasks. Do not start Milestone 2.
- Add dependencies with cargo add / npm install (real versions). Log one line of
  reasoning per dependency in your progress log.
- Ambiguity: choose the simplest option and log the assumption. Ask the human only
  with ONE batched question.
- No secrets in the repo (.env.example placeholders only). Never log secrets or full
  payloads at info level.

## 7. Report at the end of every task
What changed, files touched, commands run with real results, assumptions, skills used,
and the next task.
