import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";
import { InterruptedError } from "./errors.mjs";
import { loadLedger, recordLedger, shouldSkip } from "./ledger.mjs";
import { acquireLock, createRunLogger, loadStateOrQuarantine, saveState, writeReport } from "./persistence.mjs";
import { defaultSleep } from "./sleep.mjs";
import { approveModelRecommendation, classifyIssue, DEFAULT_ALLOWED_RULES } from "./safety.mjs";

const STATE_VERSION = 1;
const STATUS_ORDER = ["merged", "ready-to-merge", "pr-open", "fix-ready", "no-change", "failed", "human-review", "already-handled"];
const NEEDS_HUMAN_ERRORS = new Set(["TirionDisabledError", "WorkspaceNotCleanError"]);

export async function runNightCrew({ config, runId: requestedRunId, adapters, log: providedLog, createLog = (dir) => createRunLogger(dir), signal, now = () => new Date(), onIssue = async () => {} }) {
  const allowedRules = config.allowedRules ?? DEFAULT_ALLOWED_RULES;
  const stateKey = createHash("sha256").update(config.projectKey).digest("hex");
  const statePath = join(config.stateDir, `${stateKey}.json`);
  const ledgerPath = join(config.stateDir, `${stateKey}.ledger.json`);
  const releaseLock = await acquireLock(`${statePath}.lock`);
  try {
    const { state: loaded, quarantinedTo } = await loadStateOrQuarantine(statePath);
    let state = loaded;
    if (state && state.version !== STATE_VERSION) throw new Error(`Unsupported state version: ${state.version}`);
    const resuming = Boolean(state) && state.phase !== "complete";
    const runId = resuming ? state.runId : requestedRunId;
    const runDir = join(config.runsDir, runId);
    await mkdir(runDir, { recursive: true });
    // The logger is bound to the run being (re)started, so a resumed run appends to its ORIGINAL steps.jsonl.
    const log = providedLog ?? createLog(runDir);
    const ledger = await loadLedger(ledgerPath);
    const memory = new FileMemoryStore(join(config.stateDir, "memory.json"));

    if (quarantinedTo) await log("state-corrupt-quarantined", { quarantinedTo });
    if (!resuming) {
      state = { version: STATE_VERSION, runId, projectKey: config.projectKey, phase: "fetching", issueCursor: 0, results: [], issues: [] };
      await saveState(statePath, state);
      await log("run-started", { runId, resumed: false });
    } else {
      await log("run-resumed", { runId, phase: state.phase, issueCursor: state.issueCursor });
    }
    const checkpoint = async (phase) => {
      state.phase = phase;
      state.updatedAt = now().toISOString();
      await saveState(statePath, state);
      await log("checkpoint-saved", { phase, issueCursor: state.issueCursor });
    };
    const ledgerRecord = (issueKey, outcome, detail) => recordLedger(ledgerPath, ledger, issueKey, outcome, detail, now().toISOString());
    const fileOf = (issue) => {
      const component = typeof issue.component === "string" ? issue.component : "";
      return component.startsWith(`${config.projectKey}:`) ? component.slice(config.projectKey.length + 1) : component || undefined;
    };
    const settle = async (index, issue, result, outcome) => {
      state.results.push({ rule: issue.rule, file: fileOf(issue), line: issue.line, ...result });
      state.issueCursor = index + 1;
      if (outcome) await ledgerRecord(issue.key, outcome, result.reason);
      await checkpoint("triaging");
      await onIssue(issue, result);
    };

    if (state.pendingSubmission) {
      const { issueKey, pr, branch } = state.pendingSubmission;
      if (pr) {
        // The PR was already opened before the crash: keep tracking it through the SonarQube gate.
        state.results.push({ issueKey, status: "pr-open", reason: `recovered after restart: PR #${pr.number} (${pr.url}) was already open; waiting for the SonarQube pull-request gate`, pr });
        await log("interrupted-submission-recovered-pr", { issueKey, pr: pr.number });
      } else {
        const where = branch ? `; branch ${branch} may exist locally or on the remote` : "";
        state.results.push({ issueKey, status: "human-review", reason: `process stopped during Tirion invocation; inspect workspace before retrying${where}` });
        await log("interrupted-submission-needs-review", { issueKey, branch });
      }
      state.pendingSubmission = null;
      state.issueCursor += 1;
      await ledgerRecord(issueKey, "attempted", pr ? `PR #${pr.number} recovered after restart` : "interrupted during Tirion invocation");
      await checkpoint("triaging");
    }
    if (state.phase === "fetching") {
      await log("issue-fetch-started", { projectKey: config.projectKey });
      state.issues = await adapters.fetchIssues();
      await log("issues-fetched", { count: state.issues.length });
      await checkpoint("triaging");
    }
    if (state.phase === "triaging") {
      for (let index = state.issueCursor; index < state.issues.length; index += 1) {
        if (signal?.aborted) {
          await log("stopped-gracefully", { phase: state.phase, issueCursor: state.issueCursor });
          return { state, statePath, runDir, stopped: true };
        }
        const issue = state.issues[index];
        const prior = ledger.entries[issue.key];
        if (shouldSkip(prior, now().getTime())) {
          await log("issue-already-handled", { issueKey: issue.key, outcome: prior.outcome });
          await settle(index, issue, { issueKey: issue.key, status: "already-handled", reason: `handled on ${prior.at} (${prior.outcome}): ${prior.detail}` });
          continue;
        }
        // 1) Strict allowlist FIRST: ineligible issues never reach the model or Tirion.
        const baseline = classifyIssue(issue, { allowedRules });
        if (baseline.decision !== "candidate") {
          await log("allowlist-rejected", { issueKey: issue.key, reasons: baseline.reasons });
          await settle(index, issue, { issueKey: issue.key, status: "human-review", reason: baseline.reasons.join("; ") });
          continue;
        }
        // 2) Triage agent (advisory second opinion, only on allowlisted candidates).
        await log("triage-started", { issueKey: issue.key });
        let recommendation;
        try {
          recommendation = await adapters.triage(issue);
        } catch (error) {
          await log("triage-failed-review", { issueKey: issue.key, error: error.message });
          await settle(index, issue, { issueKey: issue.key, status: "human-review", reason: `triage unavailable: ${error.message}` });
          continue;
        }
        const decision = approveModelRecommendation(issue, recommendation, { allowedRules });
        const rationale = typeof recommendation?.rationale === "string" ? recommendation.rationale.slice(0, 500) : undefined;
        await log("triage-completed", { issueKey: issue.key, recommendation: recommendation?.decision, decision: decision.decision, rationale });
        if (decision.decision !== "candidate") {
          await settle(index, issue, { issueKey: issue.key, status: "human-review", reason: decision.reasons.join("; ") || rationale || "not explicitly safe", rationale }, "model-review");
          continue;
        }
        // 3) Tirion, with a crash-safe pending marker.
        state.pendingSubmission = { issueKey: issue.key, phase: "submission-started", startedAt: now().toISOString() };
        await checkpoint("applying");
        await log("tirion-submission-started", { issueKey: issue.key });
        let result;
        let outcome = null;
        try {
          const onProgress = async (progress) => {
            Object.assign(state.pendingSubmission, progress);
            await saveState(statePath, state);
            await log("tirion-progress", { issueKey: issue.key, ...(progress.pr ? { pr: progress.pr.number, branch: progress.pr.branch } : progress) });
          };
          const output = await adapters.applyFix(issue, { signal, onProgress });
          await log("tirion-output", { issueKey: issue.key, stdoutTail: output?.stdoutTail, stderrTail: output?.stderrTail, changedFiles: output?.changedFiles ?? null });
          const files = output?.changedFiles;
          if (output?.pr) {
            result = { issueKey: issue.key, status: "pr-open", reason: `Tirion opened PR #${output.pr.number} (${output.pr.url}) from ${output.pr.branch}; waiting for the SonarQube pull-request gate`, rationale, pr: output.pr };
          } else if (Array.isArray(files) && files.length === 0) {
            result = { issueKey: issue.key, status: "no-change", reason: "Tirion exited 0 but modified no files", rationale };
          } else {
            result = { issueKey: issue.key, status: "submitted", reason: Array.isArray(files) ? `Tirion changed: ${files.join(", ")}` : "Tirion command completed (changed files unknown: workspace is not a git repo)", rationale };
          }
          outcome = "attempted";
          await log("tirion-submission-completed", { issueKey: issue.key, status: result.status });
        } catch (error) {
          if (error instanceof InterruptedError || error?.name === "InterruptedError") {
            await log("tirion-interrupted", { issueKey: issue.key }); // pendingSubmission stays set: resume marks it for review
            throw error;
          }
          const disabled = NEEDS_HUMAN_ERRORS.has(error?.name);
          result = { issueKey: issue.key, status: disabled ? "human-review" : "failed", reason: error.message, rationale };
          outcome = disabled ? null : "failed";
          await log("tirion-submission-failed", { issueKey: issue.key, error: error.message });
        }
        state.pendingSubmission = null;
        await settle(index, issue, result, outcome);
        try {
          await remember(memory, issue, result);
        } catch (error) {
          await log("memory-write-failed", { error: error.message });
        }
      }
      await checkpoint("pr-gates");
    }
    if (state.phase === "pr-gates") {
      const stopped = await resolvePrGates({ state, config, adapters, log, checkpoint, signal, now });
      if (stopped) return { state, statePath, runDir, stopped: true };
      await checkpoint("quality-gate");
    }
    if (state.phase === "quality-gate") {
      await log("main-quality-gate-check-started");
      try {
        state.qualityGate = await adapters.qualityGate();
        await log("main-quality-gate-checked", { status: state.qualityGate?.status ?? "unknown" });
      } catch (error) {
        state.qualityGate = { status: "UNAVAILABLE", error: error.message };
        await log("main-quality-gate-check-failed", { error: error.message });
      }
      state.results = applyGate(state.results, state.qualityGate?.status);
      await checkpoint("reporting");
    }
    if (state.phase === "reporting") {
      let summary;
      try {
        summary = await adapters.summarize({ projectKey: config.projectKey, results: state.results, qualityGate: state.qualityGate });
      } catch (error) {
        summary = `(agent summary unavailable: ${error.message}; the counts and list below are generated deterministically)`;
        await log("summary-failed", { error: error.message });
      }
      const reportPath = await writeReport(runDir, makeHandover(state, summary));
      await log("handover-written", { reportPath });
      await log("run-summary", {
        projectKey: config.projectKey,
        qualityGate: state.qualityGate?.status ?? "UNKNOWN",
        summary: typeof summary === "string" ? summary.slice(0, 2000) : undefined,
        results: state.results.map((item) => ({
          issueKey: item.issueKey, status: item.status, reason: String(item.reason ?? "").slice(0, 300),
          rule: item.rule, file: item.file, line: item.line,
          pr: item.pr ? { number: item.pr.number, url: item.pr.url, branch: item.pr.branch } : undefined
        }))
      });
      state.reportPath = reportPath;
      await checkpoint("complete");
    }
    return { state, statePath, runDir };
  } finally {
    await releaseLock();
  }
}

/**
 * Polls SonarQube for every open Tirion PR until its PR gate resolves (or the wait expires).
 * Progress and each PR's openedAt are in the checkpoint, so killing the process mid-wait resumes the wait.
 */
async function resolvePrGates({ state, config, adapters, log, checkpoint, signal, now }) {
  const waitMs = config.prWaitMs ?? 20 * 60_000;
  const pollMs = config.prPollMs ?? 30_000;
  const sleep = adapters.sleep ?? defaultSleep;
  const pending = () => state.results.filter((item) => item.status === "pr-open");
  while (pending().length > 0) {
    if (signal?.aborted) {
      await log("stopped-gracefully", { phase: "pr-gates", waiting: pending().length });
      return true;
    }
    for (const item of pending()) {
      let gate;
      try {
        gate = await adapters.prGateStatus(item.pr);
      } catch (error) {
        gate = { state: "pending", detail: error.message };
        await log("pr-gate-poll-failed", { issueKey: item.issueKey, error: error.message });
      }
      const expired = now().getTime() - Date.parse(item.pr.openedAt) >= waitMs;
      if (gate.state === "pending" && !expired) continue;
      if (gate.state === "OK") {
        Object.assign(item, { status: "ready-to-merge", reason: `SonarQube gate passed on PR #${item.pr.number} (${item.pr.url}); awaiting human merge` });
        if (config.autoMerge && adapters.mergePr) {
          try {
            const merged = await adapters.mergePr(item.pr);
            if (merged?.merged) Object.assign(item, { status: "merged", reason: `SonarQube gate passed; PR #${item.pr.number} squash-merged (${item.pr.url})` });
          } catch (error) {
            item.reason += `; auto-merge failed: ${error.message}`;
          }
        }
      } else if (gate.state === "ERROR" || gate.state === "WARN") {
        Object.assign(item, { status: "failed", reason: `SonarQube PR gate ${gate.state} on PR #${item.pr.number} (${item.pr.url}): ${(gate.failedConditions ?? []).join("; ") || "see SonarQube"}` });
      } else if (gate.state === "pending") {
        Object.assign(item, { status: "human-review", reason: `SonarQube analysis of PR #${item.pr.number} (${item.pr.url}) did not finish within ${Math.round(waitMs / 60_000)} min` });
      } else {
        Object.assign(item, { status: "human-review", reason: `SonarQube PR gate could not be determined for PR #${item.pr.number}: ${gate.detail ?? gate.state}` });
      }
      await log("pr-gate-resolved", { issueKey: item.issueKey, status: item.status, pr: item.pr.number });
      await checkpoint("pr-gates");
    }
    if (pending().length > 0) await sleep(pollMs, signal);
  }
  return false;
}

/** Only an explicit OK gate lets a Tirion change become "fix-ready"; a failed gate is "failed", an unknown gate is "human-review". */
export function applyGate(results, gateStatus) {
  return results.map((item) => {
    if (item.status !== "submitted") return item;
    if (gateStatus === "OK") return { ...item, status: "fix-ready", reason: `${item.reason}; main quality gate is OK (note: change is uncommitted, so the gate does not yet reflect it)` };
    if (gateStatus === "ERROR" || gateStatus === "WARN") return { ...item, status: "failed", reason: `main quality gate status: ${gateStatus}` };
    return { ...item, status: "human-review", reason: "main quality gate could not be verified" };
  });
}

async function remember(memory, issue, result) {
  await memory.put({ scope: "user", ownerId: "tech-debt-night-crew", content: `Issue ${issue.key}: ${result.status}. ${result.reason}`, tags: ["sonarqube", "nightly-handover"], importance: 0.5 });
}

function makeHandover(state, modelSummary) {
  const counts = state.results.reduce((total, item) => {
    total[item.status] = (total[item.status] ?? 0) + 1;
    return total;
  }, {});
  return [
    `# Morning handover — ${state.runId}`, "",
    `- Project: ${state.projectKey ?? "configured public project"}`,
    `- Quality gate on main: **${state.qualityGate?.status ?? "UNKNOWN"}**`,
    ...STATUS_ORDER.map((status) => `- ${status}: ${counts[status] ?? 0}`),
    "", "## Agent summary", modelSummary, "", "## Issue results",
    ...(state.results.length ? state.results.map((item) => `- ${item.issueKey}: **${item.status}** — ${item.reason}`) : ["- No open issues processed."]),
    "", "> ready-to-merge = Tirion opened a PR and the SonarQube pull-request gate passed; a human still merges (unless AUTO_MERGE is on). fix-ready (local mode only) = uncommitted change that SonarQube has NOT analysed.", ""
  ].join("\n");
}
