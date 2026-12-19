import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";
import { approveModelRecommendation } from "./safety.mjs";
import { loadState, saveState, writeReport } from "./persistence.mjs";

const STATE_VERSION = 1;

export async function runNightCrew({ config, runId: requestedRunId, adapters, log, onIssue = async () => {} }) {
  const stateKey = createHash("sha256").update(config.projectKey).digest("hex");
  const statePath = join(config.stateDir, `${stateKey}.json`);
  let state = await loadState(statePath);
  if (state && state.version !== STATE_VERSION) throw new Error(`Unsupported state version: ${state.version}`);
  const resuming = state && state.phase !== "complete";
  const runId = resuming ? state.runId : requestedRunId;
  const runDir = join(config.runsDir, runId);
  await mkdir(runDir, { recursive: true });
  const memory = new FileMemoryStore(join(config.stateDir, "memory.json"));
  if (!resuming) {
    state = { version: STATE_VERSION, runId, projectKey: config.projectKey, phase: "fetching", issueCursor: 0, results: [], issues: [] };
    await saveState(statePath, state);
    await log("run-started", { runId, resumed: false });
  } else {
    await log("run-resumed", { runId, phase: state.phase, issueCursor: state.issueCursor });
  }
  const checkpoint = async (phase) => {
    state.phase = phase;
    state.updatedAt = new Date().toISOString();
    await saveState(statePath, state);
    await log("checkpoint-saved", { phase, issueCursor: state.issueCursor });
  };

  if (state.pendingSubmission) {
    state.results.push({ issueKey: state.pendingSubmission.issueKey, status: "human-review", reason: "process stopped during Tirion invocation; inspect workspace before retrying" });
    state.pendingSubmission = null;
    state.issueCursor += 1;
    await log("interrupted-submission-needs-review", { issueKey: state.results.at(-1).issueKey });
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
      const issue = state.issues[index];
      await log("triage-started", { issueKey: issue.key });
      let recommendation;
      try {
        recommendation = await adapters.triage(issue);
      } catch (error) {
        state.results.push({ issueKey: issue.key, status: "human-review", reason: `triage unavailable: ${error.message}` });
        state.issueCursor = index + 1;
        await checkpoint("triaging");
        await log("triage-failed-review", { issueKey: issue.key });
        continue;
      }
      const decision = approveModelRecommendation(issue, recommendation);
      await log("triage-completed", { issueKey: issue.key, recommendation: recommendation.decision, decision: decision.decision });
      if (decision.decision !== "candidate") {
        state.results.push({ issueKey: issue.key, status: "human-review", reason: decision.reasons.join("; ") || recommendation.rationale || "not explicitly safe" });
        state.issueCursor = index + 1;
        await checkpoint("triaging");
        await onIssue(issue, state.results.at(-1));
        continue;
      }
      state.pendingSubmission = { issueKey: issue.key, phase: "submission-started" };
      await checkpoint("applying");
      await log("tirion-submission-started", { issueKey: issue.key });
      try {
        await adapters.applyFix(issue);
        state.results.push({ issueKey: issue.key, status: "submitted", reason: "Tirion command completed" });
        await log("tirion-submission-completed", { issueKey: issue.key });
      } catch (error) {
        const status = /TIRION_ENABLED is not true/.test(error.message) ? "human-review" : "failed";
        state.results.push({ issueKey: issue.key, status, reason: error.message });
        await log("tirion-submission-failed", { issueKey: issue.key, error: error.message });
      }
      await remember(memory, issue, state.results.at(-1));
      state.pendingSubmission = null;
      state.issueCursor = index + 1;
      await checkpoint("triaging");
      await onIssue(issue, state.results.at(-1));
    }
    await checkpoint("quality-gate");
  }
  if (state.phase === "quality-gate") {
    await log("main-quality-gate-check-started");
    try {
      state.qualityGate = await adapters.qualityGate();
      await log("main-quality-gate-checked", { status: state.qualityGate?.status ?? "unknown" });
    } catch (error) {
      state.qualityGate = { status: "ERROR", error: error.message };
      await log("main-quality-gate-check-failed", { error: error.message });
    }
    const gateStatus = state.qualityGate?.status;
    state.results = state.results.map((item) => {
      if (item.status !== "submitted") return item;
      if (gateStatus === "OK") return { ...item, status: "passed", reason: "Tirion completed and SonarQube main quality gate is OK" };
      if (gateStatus === "ERROR" || !gateStatus) return { ...item, status: "human-review", reason: "main quality gate could not be verified" };
      return { ...item, status: "failed", reason: `main quality gate status: ${gateStatus}` };
    });
    await checkpoint("reporting");
  }
  if (state.phase === "reporting") {
    const report = await adapters.summarize({ projectKey: config.projectKey, results: state.results, qualityGate: state.qualityGate });
    const reportPath = await writeReport(runDir, makeHandover(state, report));
    await log("handover-written", { reportPath });
    state.reportPath = reportPath;
    await checkpoint("complete");
  }
  return { state, statePath, runDir };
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
    `- Passed: ${counts.passed ?? 0}`, `- Failed: ${counts.failed ?? 0}`,
    `- Submitted to Tirion: ${counts.submitted ?? 0}`, `- Needs human review: ${counts["human-review"] ?? 0}`,
    "", "## Agent summary", modelSummary, "", "## Issue results",
    ...(state.results.length ? state.results.map((item) => `- ${item.issueKey}: **${item.status}** — ${item.reason}`) : ["- No open issues processed."]),
    "", "> A submitted change is not considered passed until SonarQube confirms the main quality gate. Review workspace changes before merging.", ""
  ].join("\n");
}
