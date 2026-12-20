import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { InterruptedError, TirionDisabledError } from "../src/errors.mjs";
import { loadLedger } from "../src/ledger.mjs";
import { loadState, saveState } from "../src/persistence.mjs";
import { applyGate, runNightCrew } from "../src/workflow.mjs";
import { baseAdapters, configFor, safeIssue, stateFile, tempRoot } from "./helpers.mjs";

const readLog = async (dir) => (await readFile(join(dir, "steps.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
const withRoot = (body) => async () => { const root = await tempRoot(); try { await body(root); } finally { await rm(root, { recursive: true, force: true }); } };

test("allowlist runs BEFORE the model: ineligible issues never reach the agent or Tirion", withRoot(async (root) => {
  let triageCalls = 0;
  const issues = [{ ...safeIssue, key: "V1", type: "VULNERABILITY" }, { ...safeIssue, key: "R1", rule: "javascript:S9999" }];
  const out = await runNightCrew({
    config: configFor(root), runId: "r1",
    adapters: baseAdapters({ fetchIssues: async () => issues, triage: async () => { triageCalls += 1; return { decision: "safe" }; }, applyFix: async () => assert.fail("must not run") })
  });
  assert.equal(triageCalls, 0);
  assert.deepEqual(out.state.results.map((r) => r.status), ["human-review", "human-review"]);
  assert.equal(out.state.phase, "complete");
}));

test("happy path: triager -> Tirion -> gate OK gives fix-ready, with output and changed files logged", withRoot(async (root) => {
  const out = await runNightCrew({ config: configFor(root), runId: "r2", adapters: baseAdapters({ fetchIssues: async () => [safeIssue] }) });
  assert.equal(out.state.results[0].status, "fix-ready");
  assert.match(out.state.results[0].reason, /src\/a\.js/);
  assert.equal(out.state.results[0].rationale, "mechanical");
  const entries = await readLog(out.runDir);
  const tirion = entries.find((e) => e.step === "tirion-output");
  assert.deepEqual(tirion.changedFiles, ["src/a.js"]);
  assert.match(await readFile(out.state.reportPath, "utf8"), /fix-ready: 1/);
}));

test("Tirion that changes nothing is reported as no-change", withRoot(async (root) => {
  const out = await runNightCrew({ config: configFor(root), runId: "r3", adapters: baseAdapters({ fetchIssues: async () => [safeIssue], applyFix: async () => ({ changedFiles: [] }) }) });
  assert.equal(out.state.results[0].status, "no-change");
}));

test("unknown changed files (non-git workspace) still submits", withRoot(async (root) => {
  const out = await runNightCrew({ config: configFor(root), runId: "r3b", adapters: baseAdapters({ fetchIssues: async () => [safeIssue], applyFix: async () => ({ changedFiles: null }) }) });
  assert.equal(out.state.results[0].status, "fix-ready");
  assert.match(out.state.results[0].reason, /unknown/);
}));

test("model 'review' and triage errors go to humans", withRoot(async (root) => {
  const issues = [safeIssue, { ...safeIssue, key: "A2" }];
  let call = 0;
  const out = await runNightCrew({
    config: configFor(root), runId: "r4",
    adapters: baseAdapters({ fetchIssues: async () => issues, triage: async () => { call += 1; if (call === 1) return { decision: "review", rationale: "unclear" }; throw new Error("model down"); } })
  });
  assert.equal(out.state.results[0].status, "human-review");
  assert.match(out.state.results[1].reason, /triage unavailable: model down/);
}));

test("Tirion disabled -> human-review and not recorded in the ledger; real failure -> failed", withRoot(async (root) => {
  const issues = [safeIssue, { ...safeIssue, key: "A2" }];
  let n = 0;
  const out = await runNightCrew({
    config: configFor(root), runId: "r5",
    adapters: baseAdapters({ fetchIssues: async () => issues, applyFix: async () => { n += 1; throw n === 1 ? new TirionDisabledError() : new Error("tirion crashed"); } })
  });
  assert.deepEqual(out.state.results.map((r) => r.status), ["human-review", "failed"]);
  const ledger = await loadLedger(join(root, "state", `${(await import("node:crypto")).createHash("sha256").update("public-project").digest("hex")}.ledger.json`));
  assert.equal(ledger.entries.A1, undefined);
  assert.equal(ledger.entries.A2.outcome, "failed");
}));

test("gate mapping: ERROR is a FAILED gate, only unknown/unavailable is human-review", () => {
  const submitted = [{ issueKey: "x", status: "submitted", reason: "r" }, { issueKey: "y", status: "no-change", reason: "r" }];
  assert.equal(applyGate(submitted, "OK")[0].status, "fix-ready");
  assert.equal(applyGate(submitted, "ERROR")[0].status, "failed");
  assert.equal(applyGate(submitted, "WARN")[0].status, "failed");
  assert.equal(applyGate(submitted, "NONE")[0].status, "human-review");
  assert.equal(applyGate(submitted, "UNAVAILABLE")[0].status, "human-review");
  assert.equal(applyGate(submitted, undefined)[0].status, "human-review");
  assert.equal(applyGate(submitted, "ERROR")[1].status, "no-change");
});

test("quality-gate fetch failure is recorded as UNAVAILABLE, not as a failed gate", withRoot(async (root) => {
  const out = await runNightCrew({ config: configFor(root), runId: "r6", adapters: baseAdapters({ fetchIssues: async () => [safeIssue], qualityGate: async () => { throw new Error("503"); } }) });
  assert.equal(out.state.qualityGate.status, "UNAVAILABLE");
  assert.equal(out.state.results[0].status, "human-review");
}));

test("summary failure falls back to a deterministic handover", withRoot(async (root) => {
  const out = await runNightCrew({ config: configFor(root), runId: "r7", adapters: baseAdapters({ summarize: async () => { throw new Error("model down"); } }) });
  assert.equal(out.state.phase, "complete");
  assert.match(await readFile(out.state.reportPath, "utf8"), /agent summary unavailable/);
}));

test("PULL THE PLUG: interrupted Tirion run resumes in the ORIGINAL run dir and logs there", withRoot(async (root) => {
  const config = configFor(root);
  const path = stateFile(config.stateDir, "public-project");
  await saveState(path, { version: 1, runId: "orig-run", projectKey: "public-project", phase: "applying", issueCursor: 0, issues: [safeIssue, { ...safeIssue, key: "A2" }], results: [], pendingSubmission: { issueKey: "A1", phase: "submission-started" } });
  let triaged = [];
  const out = await runNightCrew({
    config, runId: "brand-new-process-run",
    adapters: baseAdapters({ triage: async (i) => { triaged.push(i.key); return { decision: "safe" }; } })
  });
  assert.equal(out.state.runId, "orig-run");
  assert.deepEqual(triaged, ["A2"]); // A1 not repeated
  assert.equal(out.state.results[0].status, "human-review");
  const entries = await readLog(join(root, "runs", "orig-run"));
  assert.ok(entries.some((e) => e.step === "run-resumed"));
  assert.ok(entries.some((e) => e.step === "interrupted-submission-needs-review"));
  assert.ok(entries.some((e) => e.step === "handover-written"));
  await assert.rejects(readFile(join(root, "runs", "brand-new-process-run", "steps.jsonl")), { code: "ENOENT" });
}));

test("resume starts at the saved cursor and never redoes completed issues", withRoot(async (root) => {
  const config = configFor(root);
  await saveState(stateFile(config.stateDir, "public-project"), { version: 1, runId: "rr", phase: "triaging", issueCursor: 1, issues: [safeIssue, { ...safeIssue, key: "A2" }], results: [{ issueKey: "A1", status: "human-review", reason: "done" }] });
  const seen = [];
  const out = await runNightCrew({ config, runId: "x", adapters: baseAdapters({ triage: async (i) => { seen.push(i.key); return { decision: "review" }; } }) });
  assert.deepEqual(seen, ["A2"]);
  assert.equal(out.state.results.length, 2);
}));

test("an Omega-side InterruptedError leaves the pending marker so resume flags it", withRoot(async (root) => {
  const config = configFor(root);
  await assert.rejects(runNightCrew({ config, runId: "ri", adapters: baseAdapters({ fetchIssues: async () => [safeIssue], applyFix: async () => { throw new InterruptedError(); } }) }), InterruptedError);
  const saved = await loadState(stateFile(config.stateDir, "public-project"));
  assert.equal(saved.phase, "applying");
  assert.equal(saved.pendingSubmission.issueKey, "A1");
  const resumed = await runNightCrew({ config, runId: "ignored", adapters: baseAdapters() });
  assert.equal(resumed.state.runId, "ri");
  assert.equal(resumed.state.results[0].status, "human-review");
  assert.equal(resumed.state.phase, "complete");
}));

test("graceful stop checkpoints between issues and resumes without repeats", withRoot(async (root) => {
  const config = configFor(root);
  const controller = new AbortController();
  const issues = [safeIssue, { ...safeIssue, key: "A2" }, { ...safeIssue, key: "A3" }];
  const applied = [];
  const adapters = baseAdapters({ fetchIssues: async () => issues, applyFix: async (i) => { applied.push(i.key); if (i.key === "A1") controller.abort(); return { changedFiles: ["f"] }; } });
  const first = await runNightCrew({ config, runId: "gs", adapters, signal: controller.signal });
  assert.equal(first.stopped, true);
  assert.equal(first.state.issueCursor, 1);
  const second = await runNightCrew({ config, runId: "ignored", adapters });
  assert.deepEqual(applied, ["A1", "A2", "A3"]);
  assert.equal(second.state.phase, "complete");
  assert.equal(second.state.results.length, 3);
}));

test("cross-night ledger: a later run does not re-triage or re-submit handled issues", withRoot(async (root) => {
  const config = configFor(root);
  let applies = 0;
  const adapters = baseAdapters({ fetchIssues: async () => [safeIssue], applyFix: async () => { applies += 1; return { changedFiles: ["f"] }; } });
  await runNightCrew({ config, runId: "night1", adapters });
  const night2 = await runNightCrew({ config, runId: "night2", adapters: { ...adapters, triage: async () => assert.fail("must not re-triage") } });
  assert.equal(applies, 1);
  assert.equal(night2.state.results[0].status, "already-handled");
}));

test("corrupt state file is quarantined and the run starts fresh", withRoot(async (root) => {
  const config = configFor(root);
  const path = stateFile(config.stateDir, "public-project");
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(config.stateDir, { recursive: true });
  await writeFile(path, "{ truncated");
  const out = await runNightCrew({ config, runId: "fresh", adapters: baseAdapters() });
  assert.equal(out.state.phase, "complete");
  assert.ok((await readLog(out.runDir)).some((e) => e.step === "state-corrupt-quarantined"));
}));

test("unsupported state version is refused and a second concurrent run is blocked", withRoot(async (root) => {
  const config = configFor(root);
  await saveState(stateFile(config.stateDir, "public-project"), { version: 99 });
  await assert.rejects(runNightCrew({ config, runId: "v", adapters: baseAdapters() }), /Unsupported state version/);
  await saveState(stateFile(config.stateDir, "public-project"), { version: 1, runId: "c", phase: "complete", issueCursor: 0, results: [], issues: [] });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = runNightCrew({ config, runId: "c1", adapters: baseAdapters({ fetchIssues: () => gate.then(() => []) }) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await assert.rejects(runNightCrew({ config, runId: "c2", adapters: baseAdapters() }), /Another run is active/);
  release();
  await first;
}));

const prInfo = (n = 5) => ({ number: n, url: `https://gh/pr/${n}`, branch: `night-crew/A1-${n}`, headSha: "abc", repo: "a/b", openedAt: "2026-12-19T00:00:00.000Z" });
const prAdapters = (gates, extra = {}) => baseAdapters({
  fetchIssues: async () => [safeIssue],
  applyFix: async () => ({ changedFiles: ["src/a.js"], pr: prInfo() }),
  prGateStatus: async () => gates.shift() ?? gates.at(-1),
  sleep: async () => {},
  ...extra
});

test("BEST TIER: Tirion PR waits for the SonarQube PR gate; only OK becomes ready-to-merge (and is not merged)", withRoot(async (root) => {
  let merges = 0;
  const gates = [{ state: "pending" }, { state: "pending" }, { state: "OK" }];
  const out = await runNightCrew({ config: configFor(root, { autoMerge: false }), runId: "p1", now: () => new Date("2026-12-19T00:05:00Z"), adapters: prAdapters(gates, { mergePr: async () => { merges += 1; return { merged: true }; } }) });
  assert.equal(out.state.results[0].status, "ready-to-merge");
  assert.match(out.state.results[0].reason, /awaiting human merge/);
  assert.equal(merges, 0);
  assert.equal(gates.length, 0);
  const steps = (await readLog(out.runDir)).map((e) => e.step);
  assert.ok(steps.indexOf("tirion-submission-completed") < steps.indexOf("pr-gate-resolved"));
  assert.match(await readFile(out.state.reportPath, "utf8"), /ready-to-merge: 1/);
}));

test("PR gate ERROR is failed with the failing conditions; the change is never ready", withRoot(async (root) => {
  const out = await runNightCrew({ config: configFor(root), runId: "p2", now: () => new Date("2026-12-19T00:05:00Z"), adapters: prAdapters([{ state: "ERROR", failedConditions: ["new_coverage LT 80 (actual 50)"] }]) });
  assert.equal(out.state.results[0].status, "failed");
  assert.match(out.state.results[0].reason, /new_coverage LT 80/);
}));

test("auto-merge (opt-in) merges only after the PR gate is OK, pinned to the analysed sha", withRoot(async (root) => {
  const mergedWith = [];
  const ok = await runNightCrew({ config: configFor(root, { autoMerge: true }), runId: "p3", now: () => new Date("2026-12-19T00:05:00Z"), adapters: prAdapters([{ state: "OK" }], { mergePr: async (pr) => { mergedWith.push(pr.headSha); return { merged: true }; } }) });
  assert.equal(ok.state.results[0].status, "merged");
  assert.deepEqual(mergedWith, ["abc"]);
  const failedGate = await runNightCrew({ config: configFor(await tempRoot(), { autoMerge: true }), runId: "p3b", now: () => new Date("2026-12-19T00:05:00Z"), adapters: prAdapters([{ state: "ERROR" }], { mergePr: async () => assert.fail("must not merge a failed PR") }) });
  assert.equal(failedGate.state.results[0].status, "failed");
  const mergeError = await runNightCrew({ config: configFor(await tempRoot(), { autoMerge: true }), runId: "p3c", now: () => new Date("2026-12-19T00:05:00Z"), adapters: prAdapters([{ state: "OK" }], { mergePr: async () => { throw new Error("405 not mergeable"); } }) });
  assert.equal(mergeError.state.results[0].status, "ready-to-merge");
  assert.match(mergeError.state.results[0].reason, /auto-merge failed: 405/);
}));

test("PR gate that never finishes times out to human-review; poll errors are retried", withRoot(async (root) => {
  let polls = 0;
  let clock = Date.parse("2026-12-19T00:00:30Z");
  const out = await runNightCrew({
    config: configFor(root, { prWaitMs: 60_000, prPollMs: 10 }), runId: "p4", now: () => new Date(clock),
    adapters: prAdapters([], { prGateStatus: async () => { polls += 1; if (polls === 1) throw new Error("sonar 503"); return { state: "pending" }; }, sleep: async () => { clock += 20_000; } })
  });
  assert.equal(out.state.results[0].status, "human-review");
  assert.match(out.state.results[0].reason, /did not finish within 1 min/);
  assert.ok(polls >= 3);
  assert.ok((await readLog(out.runDir)).some((e) => e.step === "pr-gate-poll-failed"));
}));

test("UNKNOWN/NONE PR gate goes to human-review", withRoot(async (root) => {
  const out = await runNightCrew({ config: configFor(root), runId: "p5", now: () => new Date("2026-12-19T00:05:00Z"), adapters: prAdapters([{ state: "UNKNOWN", detail: "gate status NONE" }]) });
  assert.equal(out.state.results[0].status, "human-review");
  assert.match(out.state.results[0].reason, /could not be determined/);
}));

test("PULL THE PLUG while waiting for the PR gate: resume keeps waiting on the SAME PR, no second PR, original log", withRoot(async (root) => {
  const config = configFor(root);
  const controller = new AbortController();
  let applies = 0;
  const adapters = prAdapters([], { applyFix: async () => { applies += 1; return { changedFiles: ["src/a.js"], pr: prInfo() }; }, prGateStatus: async () => { controller.abort(); return { state: "pending" }; } });
  const first = await runNightCrew({ config, runId: "w1", signal: controller.signal, now: () => new Date("2026-12-19T00:01:00Z"), adapters });
  assert.equal(first.stopped, true);
  assert.equal(first.state.phase, "pr-gates");
  assert.equal(first.state.results[0].status, "pr-open");
  const second = await runNightCrew({ config, runId: "ignored", now: () => new Date("2026-12-19T00:02:00Z"), adapters: prAdapters([{ state: "OK" }]) });
  assert.equal(second.state.runId, "w1");
  assert.equal(second.state.results[0].status, "ready-to-merge");
  assert.equal(applies, 1);
  const steps = (await readLog(join(root, "runs", "w1"))).map((e) => e.step);
  assert.ok(steps.includes("run-resumed") && steps.includes("pr-gate-resolved"));
}));

test("WorkspaceNotCleanError is human-review and is not ledgered (retried once the tree is clean)", withRoot(async (root) => {
  const { WorkspaceNotCleanError } = await import("../src/errors.mjs");
  const out = await runNightCrew({ config: configFor(root), runId: "wc", adapters: baseAdapters({ fetchIssues: async () => [safeIssue], applyFix: async () => { throw new WorkspaceNotCleanError(); } }) });
  assert.equal(out.state.results[0].status, "human-review");
  const ledger = await loadLedger(join(root, "state", `${(await import("node:crypto")).createHash("sha256").update("public-project").digest("hex")}.ledger.json`));
  assert.equal(ledger.entries.A1, undefined);
}));

test("CRASH AFTER THE PR WAS OPENED: restart recovers the PR and keeps waiting on the SonarQube gate (no orphan, no second PR)", withRoot(async (root) => {
  const config = configFor(root);
  let applies = 0;
  // exactly what the checkpoint holds when the process is killed right after the PR was created
  await saveState(stateFile(config.stateDir, "public-project"), { version: 1, runId: "cr1", projectKey: "public-project", phase: "applying", issueCursor: 0, issues: [safeIssue], results: [], pendingSubmission: { issueKey: "A1", phase: "submission-started", branch: "night-crew/A1-x", pr: prInfo() } });
  const resumed = await runNightCrew({ config, runId: "ignored", now: () => new Date("2026-12-19T00:02:00Z"), adapters: prAdapters([{ state: "OK" }], { applyFix: async () => { applies += 1; return { changedFiles: ["f"] }; } }) });
  assert.equal(resumed.state.runId, "cr1");
  assert.equal(resumed.state.results[0].status, "ready-to-merge");
  assert.equal(resumed.state.results[0].pr.number, 5);
  assert.equal(applies, 0);
  assert.ok((await readLog(resumed.runDir)).some((e) => e.step === "interrupted-submission-recovered-pr"));
}));

test("crash after the branch was pushed but before the PR: review note names the branch", withRoot(async (root) => {
  const config = configFor(root);
  await saveState(stateFile(config.stateDir, "public-project"), { version: 1, runId: "cb", projectKey: "public-project", phase: "applying", issueCursor: 0, issues: [safeIssue], results: [], pendingSubmission: { issueKey: "A1", branch: "night-crew/A1-zz" } });
  const out = await runNightCrew({ config, runId: "x", adapters: baseAdapters() });
  assert.equal(out.state.results[0].status, "human-review");
  assert.match(out.state.results[0].reason, /night-crew\/A1-zz/);
}));

test("progress is persisted to the checkpoint the moment it is reported", withRoot(async (root) => {
  const config = configFor(root);
  let midway;
  await runNightCrew({ config, runId: "pp", adapters: baseAdapters({ fetchIssues: async () => [safeIssue], applyFix: async (issue, { onProgress }) => { await onProgress({ pr: prInfo() }); midway = await loadState(stateFile(config.stateDir, "public-project")); return { changedFiles: ["f"], pr: prInfo() }; }, prGateStatus: async () => ({ state: "OK" }), sleep: async () => {} }) });
  assert.equal(midway.pendingSubmission.pr.number, 5);
}));
