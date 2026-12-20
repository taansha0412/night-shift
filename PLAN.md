# Implementation plan: Tech debt night crew

## Goal
Build a restartable Node.js service in which two Omega agents coordinate a safe nightly SonarQube Cloud triage workflow for a public GitHub repository.

## Design
1. **Agent A — Issue triager:** fetch open SonarQube issues, validate required fields, and reject security-sensitive, high-impact, or ambiguous findings for human review. Only a narrow, deterministic allowlist of low-risk issue types proceeds.
2. **Agent B — Handover coordinator:** submit each approved fix request to Tirion using `tirion --prompt`, then poll the SonarQube quality gate on `main` and summarize passed, failed, and human-review items.
3. **Crash safety:** persist a versioned JSON state file after each completed issue/phase using atomic temp-file rename. Resume from the saved phase and issue cursor on process restart; do not repeat completed work.
4. **Auditability:** append a timestamped JSONL event for every workflow step under `runs/`; produce a readable morning handover report in the same run directory.
5. **Scheduling and quality:** expose a one-shot CLI and a nightly scheduler-friendly entry point; validate configuration up front, add tests for triage/persistence, and configure/test SonarQube project analysis without requiring credentials during tests.

## Build sequence
1. Initialize the npm project and install only `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory` (never use `@omega/*`).
2. Verify the installed package exports and reference cookbook patterns before writing integrations.
3. Implement small SonarQube, Tirion, and Omega adapters plus the two-agent workflow, durable state, run logs, and scheduler command.
4. Add tests, `.env.example`, README setup/operations instructions, and SonarQube configuration.
5. Run tests, lint/format checks, and available SonarQube/static checks; document external tokens and operational prerequisites.

## Reference patterns
- Omega cookbook 39 demonstrates checkpoint persistence after every workflow superstep and resuming from the last checkpoint.
- Omega cookbook 41 demonstrates idempotent nightly scheduling and advancing schedule state only after successful work.

## Safety boundaries
- Treat SonarQube issue text as untrusted input; do not execute issue-provided commands or expose secrets to Tirion.
- Require a configured Tirion executable and public repository target; never push changes or alter branches directly from this service.
- Default ambiguous/risky issues to human review and keep credentials only in environment variables.
