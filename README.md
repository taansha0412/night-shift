# Tech debt night crew

A small Omega-based nightly workflow for reviewing open SonarQube Cloud issues on a public repository. The **Issue Triager** assesses each finding and the **Handover Writer** prepares the morning summary. The host enforces a conservative allowlist; the model cannot override it. Eligible findings are sent to Tirion using `tirion --prompt`, then the service checks the project quality gate on `main`.

## Requirements

- Node.js **22.18.0 or newer** (required by the Future AGI Omega packages).
- An OpenAI API key (or another provider supported by Omega; set `OMEGA_MODEL` accordingly).
- A public SonarQube Cloud project key; set `SONARQUBE_TOKEN` if the project/API requires authentication.
- Tirion CLI available on `PATH` if fixes should be attempted. Keep `TIRION_ENABLED=false` until you have reviewed the settings and tested the workflow. Tirion runs in the workspace selected by `TIRION_WORKDIR`.

## Setup

```sh
npm install
cp .env.example .env
```

Edit `.env` and set `SONARQUBE_PROJECT_KEY`, `OPENAI_API_KEY`, and the intended workspace. `SONARQUBE_URL` defaults to `https://sonarcloud.io`. Never commit `.env` or tokens.

For a safe dry configuration, leave `TIRION_ENABLED=false`: eligible fixes will be listed for manual action rather than executed. Set it to `true` only after the Tirion command and target workspace are verified. The workflow never commits or pushes.

## Run once

```sh
npm start
```

The command fetches open issues, checkpoints progress after each item, checks the configured project's `main` quality gate, and writes `runs/<ISO-timestamp>/handover.md` and `steps.jsonl`.

To run nightly, schedule `npm start` using your operating system's scheduler (for example, cron or Windows Task Scheduler). The process is intentionally a one-shot command, so the scheduler owns timing and does not require an always-on daemon.

## Restart and audit behavior

- `.omega-state/<sha256-project-key>.json` stores workflow phase, fetched issues, result list and next issue cursor. State updates use an atomic temporary-file rename.
- If a process stops while a Tirion invocation is in flight, the next run marks that issue for human review instead of blindly repeating the external side effect.
- The Omega `FileMemoryStore` keeps compact issue outcome notes under `.omega-state/memory.json`.
- Each event is appended with an ISO timestamp to `runs/<run-id>/steps.jsonl`.
- State and run artifacts are ignored by Git by default; back them up if their audit history must survive machine loss.

## Safety model

Only `CODE_SMELL` findings of `INFO`/`MINOR` severity in allowlisted language rule families can be considered. Security, correctness, behavior-impacting, non-allowlisted, incomplete, conventional-risk, and model-uncertain findings go to human review. The allowlist is intentionally conservative and is not a guarantee that every candidate is risk-free. Tirion is instructed not to alter behavior or unrelated files; review diffs and targeted test results before merging. Issue text is treated as untrusted input.

The current SonarQube quality gate is project-wide. When it returns `OK`, submitted work is reported as passed for the night; a failed or unavailable gate results in failed or human-review status. This does not replace review of the individual diff or branch-level validation.

## Tests and SonarQube

```sh
npm test
```

To submit analysis to SonarQube, install/configure the SonarScanner CLI and set `SONAR_TOKEN` as required by your SonarQube Cloud organization:

```sh
npm run sonar
```

`sonar-project.properties` configures source/test paths. A remote SonarQube quality gate cannot be verified without a real organization/project, token or public access, scanner, and successful analysis; unit tests do not need those credentials.

## Omega implementation references

The crash recovery design follows [Cookbook 39: crash-safe workflow](https://github.com/future-agi/omega/tree/v1.0.1/examples/cookbook/39-crash-safe-workflow): persist a checkpoint before proceeding and resume from the saved cursor. The one-shot nightly operation follows [Cookbook 41: nightly scheduled agent](https://github.com/future-agi/omega/tree/v1.0.1/examples/cookbook/41-nightly-scheduled-agent): schedule externally and keep durable progress so reruns do not repeat completed items.

Installed packages: `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory`. Do not install packages from the unrelated `@omega` scope.
