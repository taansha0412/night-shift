# Tech debt night crew

A restartable Node.js workflow for the **WeMakeDevs Night Shift** hackathon. Two **Omega** agents triage open **SonarQube Cloud** issues overnight; every code change is handed to **Tirion** (`tirion --prompt`) and shipped as a **pull request that SonarQube must pass before it can be merged**; every step is checkpointed and logged so a killed process resumes where it stopped.

**How the tools work together:** Omega agents read SonarQube's results and decide what is eligible → Tirion writes every change → each change is a PR on its own branch → SonarQube analyses the PR → only a passing PR quality gate makes it `ready-to-merge` (a human merges; optional `AUTO_MERGE=true` merges only after the gate is OK, pinned to the analysed commit).

| Agent | Job |
| --- | --- |
| **Issue Triager** | Gives an advisory safe/review verdict (with rationale) on each *allowlisted* candidate. It can only downgrade the host's decision, never upgrade it. |
| **Handover Writer** | Receives the triager's per-issue decisions and rationales plus the outcomes, and writes the morning handover. |

## Pipeline

```
fetch open issues (main) → strict rule allowlist → triager agent → Tirion on a branch → commit + push + PR
      → SonarQube analyses the PR → PR quality gate → ready-to-merge (human merges) → main-gate check → handover agent
   └────────── checkpoint after every step (atomic, fsync'd) · a log line for every event ──────────┘
```

1. **Strict allowlist first.** Only `CODE_SMELL` issues of `INFO`/`MINOR` severity (and low-severity maintainability impacts) whose **exact rule key** is in `ALLOWED_RULES` can proceed. Defaults are mechanical cleanups (unused imports/variables, commented-out code, empty statements, redundant booleans, `var`). Everything else goes to human review and never reaches the model or Tirion.
2. **Triager agent** (Omega) may veto a candidate; it can never approve something the allowlist rejected.
3. **Tirion** works on a fresh branch cut from `origin/main`, with a *minimal environment* (no `SONARQUBE_TOKEN`, no `GITHUB_TOKEN`, no unrelated API keys). Its output is redacted and logged, and a content-hash snapshot records exactly which files it changed (nothing changed → `no-change`, no PR, no branch).
4. **Commit, push, open a PR.** The branch/PR are written to the checkpoint the moment they exist, so a crash right after opening a PR cannot orphan it.
5. **SonarQube PR gate.** The workflow polls SonarQube Cloud until the analysis of *that PR's head commit* exists, then reads its quality gate: `OK` → `ready-to-merge` (or `merged` with `AUTO_MERGE=true`); `ERROR`/`WARN` → `failed` with the failing conditions; no result within `SONAR_PR_WAIT_MINUTES` or unknown → `human-review`. A restart keeps waiting on the same PR; it never opens a second one.
6. **Main gate + handover.** The `main` gate is reported as a baseline, then the handover agent writes `runs/<id>/handover.md`.

Statuses: `merged`, `ready-to-merge`, `failed`, `no-change`, `human-review`, `already-handled` (plus `fix-ready` only in the optional local mode, `PR_GATING=false`, where nothing is pushed and SonarQube has *not* analysed the change).

## Requirements

- Node.js **22.18+**
- A SonarQube Cloud project (public repo) and `SONAR_TOKEN` (CI) / optional `SONARQUBE_TOKEN` (private API access)
- An LLM key for the Omega agents (default `gemini:gemini-2.5-flash` → `GEMINI_API_KEY`)
- Tirion CLI on `PATH` when `TIRION_ENABLED=true`
- For PR-gated mode (default when Tirion is enabled): a **GitHub token** (fine-grained PAT with *Contents* and *Pull requests* read/write on the target repo) as `GITHUB_TOKEN`, and `TIRION_WORKDIR` must be a git clone whose `origin` is that GitHub repo. The PR branch lives in the same repo so the CI scan has its secrets (fork PRs would not).

### Two repos (recommended)

- **This repo (the tool):** `tech-debt-night-crew`, with its own passing gate on `main`.
- **A target repo** (your own sample project with real SonarQube issues): set `SONARQUBE_PROJECT_KEY` to the target's Sonar project, `TIRION_WORKDIR` to a clone of the target, and add the same `sonar.yml` workflow to the target so every Tirion PR is analysed. The crew then visibly discovers issues, fixes them via Tirion PRs, and SonarQube gates each one.

## Setup

```sh
npm install
cp .env.example .env     # set SONARQUBE_PROJECT_KEY, GEMINI_API_KEY, TIRION_WORKDIR, ...
```

Configuration is validated up front (project key format, model API key, workspace exists, Tirion binary found when enabled, GitHub token + git remote for PR mode) before any state is touched. Never commit `.env`.

### SonarQube Cloud + CI

1. Import the GitHub repo in SonarQube Cloud; note the **organization** and **project key**.
2. In GitHub → Settings → Secrets and variables → Actions: add secret `SONAR_TOKEN`, and variables `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`.
3. Turn **off** Automatic Analysis in SonarQube Cloud (CI-based analysis is used so coverage is reported).
4. Push to `main`: `.github/workflows/sonar.yml` runs the tests with coverage (`lcov.info`) and the scan. Keep the default quality gate as is; do not weaken it.

## Run

```sh
npm start        # one pass (cron-friendly)
npm run watch    # long-running supervisor: cycle → idle with heartbeats → cycle …
```

Watch mode settings: `WATCH_INTERVAL_MINUTES` (default 30), `HEARTBEAT_SECONDS` (default 60), `MAX_RUNTIME_HOURS` (default 0 = until stopped). Heartbeat lines are genuine liveness records (timestamp, uptime, cycles completed); real work is logged by the cycle runs.

`SIGINT`/`SIGTERM` stop gracefully between issues and while waiting on a PR gate (progress is saved). If a signal arrives while Tirion is running, Tirion is stopped and that issue is flagged for review on the next start. Uncommitted leftovers are `git stash`ed, never deleted; a dirty tree you created yourself makes the crew refuse to start.

### Morning report

`runs/morning-report.html` (open in a browser) and `runs/morning-report.md` (renders on GitHub) summarise the **whole night**, not one cycle: a plain-language verdict, hours unattended, restarts survived, what needs you (PRs ready to merge, failed gates, items for human review), a small timeline, and every issue handled with its PR link. It is built only from the `runs/*/steps.jsonl` logs, refreshed after every cycle and when the session ends (so it is current even after a hard kill), and never blocks a run. Rebuild any time with `npm run report`.

### Logs (`runs/`)

- `runs/session-<ts>/steps.jsonl` — watch-mode session: `watch-started`, `cycle-started/finished`, `heartbeat`, `watch-stopped`.
- `runs/<run-id>/steps.jsonl` + `handover.md` — one per cycle. A **resumed run appends to its original folder**, so a pull-the-plug restart shows `run-resumed` right after the interrupted step.
- `runs/` is **committed on purpose** as evidence. Never edit or hand-write log lines.
- Check the real observed span: `npm run verify-logs -- runs --min-hours 6`.

## Pull-the-plug test

1. `npm run watch` with `TIRION_ENABLED=true`.
2. While `tirion-submission-started` is the latest log line, kill the process hard (`kill -9 <pid>` / close the terminal).
   Variants worth showing: kill it (a) mid-Tirion → that issue is flagged for review, the rest continue; (b) while waiting for the Sonar PR gate → the same PR is picked up again and resolved.
3. Start `npm run watch` again. The log shows `run-resumed` (same run id, same folder) → `interrupted-submission-needs-review` (mid-Tirion) or `interrupted-submission-recovered-pr` / `pr-gate-resolved` (PR already open) → the cursor continues; completed work is not repeated.

State: `.omega-state/<sha256-project-key>.json` (phase, issues, results, cursor; written via temp file + `fsync` + rename), a run lock (blocks two concurrent runs, recovers stale locks), a corrupt-state quarantine, and a cross-night ledger (`*.ledger.json`) so issues already handled are not re-triaged or re-submitted on later nights (failed ones are retried after 24 h; delete the ledger to reset).

## Tests

```sh
npm test                 # node:test
npm run test:coverage    # also writes lcov.info for SonarQube
```

## Layout

```
src/index.mjs         CLI, config validation, signal handling, adapters wiring
src/workflow.mjs      phases, checkpoints, resume, gate mapping, handover
src/watch.mjs         long-running supervisor with heartbeats
src/safety.mjs        strict allowlist, agent specs, JSON parsing
src/integrations.mjs  Sonar API (issues, main gate, PR gate), Tirion runner (min env, redaction, changed-files), Omega agents
src/pr.mjs            branch → Tirion → commit → push → PR, workspace restore
src/git.mjs           git helpers, clean-tree/crash-leftover handling, token-safe push auth
src/github.mjs        create / squash-merge pull requests
src/report.mjs        whole-night morning report (HTML + Markdown) built from the run logs
src/persistence.mjs   durable state, logger, run lock
src/ledger.mjs        cross-night handled-issue ledger
scripts/verify-logs.mjs  measures the real span covered by runs/ logs
scripts/morning-report.mjs  rebuilds the morning report (npm run report)
```

Built with Tirion and running on [Omega](https://github.com/future-agi/omega) (`@future-agi/omega-core`, `-memory`, `-sdk`). Crash-recovery design follows Omega cookbook 39 (checkpoint, resume from cursor) and cookbook 41 (nightly scheduled agent).

## License

MIT — see [LICENSE](LICENSE).
