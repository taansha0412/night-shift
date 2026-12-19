import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveModelRecommendation, classifyIssue, parseAgentJson } from "../src/safety.mjs";
import { createRunLogger, loadState, saveState } from "../src/persistence.mjs";
import { runNightCrew } from "../src/workflow.mjs";
import { fetchMainQualityGate, fetchOpenIssues } from "../src/integrations.mjs";

const safeIssue = { key: "A1", rule: "javascript:S1125", type: "CODE_SMELL", severity: "MINOR", message: "Remove this redundant boolean literal" };

test("SonarQube issue search paginates and quality gate explicitly checks main", async () => {
  const requested = [];
  const issues = await fetchOpenIssues({
    baseUrl: "https://sonarcloud.io",
    projectKey: "public-project",
    token: "test-token",
    fetchImpl: async (url, options) => {
      requested.push({ url, options });
      const page = Number(url.searchParams.get("p"));
      return { ok: true, json: async () => ({ total: 101, issues: Array.from({ length: page === 1 ? 100 : 1 }, (_, index) => ({ key: `${page}-${index}` })) }) };
    }
  });
  assert.equal(issues.length, 101);
  assert.equal(requested.length, 2);
  assert.equal(requested[0].options.headers.authorization, "Bearer test-token");
  let gateUrl;
  const gate = await fetchMainQualityGate({
    baseUrl: "https://sonarcloud.io",
    projectKey: "public-project",
    fetchImpl: async (url) => { gateUrl = url; return { ok: true, json: async () => ({ projectStatus: { status: "OK" } }) }; }
  });
  assert.equal(gate.status, "OK");
  assert.equal(gateUrl.searchParams.get("branch"), "main");
});

test("host safety policy permits only explicitly low-risk eligible findings", () => {
  assert.equal(classifyIssue(safeIssue).decision, "candidate");
  assert.equal(classifyIssue({ ...safeIssue, severity: "CRITICAL" }).decision, "review");
  assert.equal(classifyIssue({ ...safeIssue, message: "Potential SQL injection" }).decision, "review");
  assert.equal(approveModelRecommendation(safeIssue, { decision: "safe" }).decision, "candidate");
  assert.equal(approveModelRecommendation(safeIssue, { decision: "review" }).decision, "review");
});

test("model output parser rejects invalid and non-object JSON", () => {
  assert.deepEqual(parseAgentJson('{"decision":"safe"}'), { decision: "safe" });
  assert.throws(() => parseAgentJson("not json"), /valid JSON/);
  assert.throws(() => parseAgentJson("[]"), /object/);
});

test("checkpoint is persisted atomically and missing state loads as null", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-crew-"));
  try {
    const statePath = join(root, "state", "project.json");
    assert.equal(await loadState(statePath), null);
    await saveState(statePath, { phase: "triaging", issueCursor: 1 });
    assert.deepEqual(await loadState(statePath), { phase: "triaging", issueCursor: 1 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("restart resumes the active run id and marks an interrupted external side effect for review", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-crew-"));
  try {
    const savedRunId = "previous-run";
    let triageCalls = 0;
    let applyCalls = 0;
    const projectHash = createHash("sha256").update("public-project").digest("hex");
    const statePath = join(root, "state", `${projectHash}.json`);
    await saveState(statePath, {
      version: 1,
      runId: savedRunId,
      projectKey: "public-project",
      phase: "applying",
      issueCursor: 0,
      issues: [safeIssue],
      results: [],
      pendingSubmission: { issueKey: safeIssue.key, phase: "submission-started" }
    });
    const resumed = await runNightCrew({
      config: { projectKey: "public-project", runsDir: join(root, "runs"), stateDir: join(root, "state") },
      runId: "new-process-run",
      log: createRunLogger(join(root, "runs", savedRunId)),
      adapters: {
        fetchIssues: async () => [],
        triage: async () => { triageCalls += 1; return { decision: "safe" }; },
        applyFix: async () => { applyCalls += 1; },
        qualityGate: async () => ({ status: "OK" }),
        summarize: async () => "Interrupted work requires a human review."
      }
    });
    assert.equal(resumed.state.runId, savedRunId);
    assert.equal(resumed.state.results[0].status, "human-review");
    assert.equal(triageCalls, 0);
    assert.equal(applyCalls, 0);
    assert.ok(resumed.state.reportPath.includes(savedRunId));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resume starts at saved issue cursor and logs execution steps", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-crew-"));
  try {
    const runId = "2026-12-19T02-00-00.000Z";
    const runDir = join(root, "runs", runId);
    const projectHash = createHash("sha256").update("public-project").digest("hex");
    const statePath = join(root, "state", `${projectHash}.json`);
    await saveState(statePath, { version: 1, runId, phase: "triaging", issueCursor: 1, issues: [safeIssue, { ...safeIssue, key: "A2" }], results: [{ issueKey: "A1", status: "human-review", reason: "already done" }] });
    let triageCalls = 0;
    const outcome = await runNightCrew({
      config: { projectKey: "public-project", runsDir: join(root, "runs"), stateDir: join(root, "state") },
      runId,
      log: createRunLogger(runDir),
      adapters: {
        fetchIssues: async () => [],
        triage: async () => { triageCalls += 1; return { decision: "review" }; },
        applyFix: async () => assert.fail("unsafe issue must not be submitted"),
        qualityGate: async () => ({ status: "OK" }),
        summarize: async () => "One issue remains for manual review."
      }
    });
    assert.equal(triageCalls, 1);
    assert.equal(outcome.state.results.length, 2);
    assert.equal(outcome.state.phase, "complete");
    const entries = (await readFile(join(runDir, "steps.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(entries.every((entry) => Number.isFinite(Date.parse(entry.timestamp))));
    assert.ok(entries.some((entry) => entry.step === "handover-written"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
