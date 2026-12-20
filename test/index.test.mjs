import assert from "node:assert/strict";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { configuration, main, run, runWatchSession, validateEnvironment } from "../src/index.mjs";
import { safeIssue, tempRoot } from "./helpers.mjs";

const envFor = (root, extra = {}) => ({ SONARQUBE_PROJECT_KEY: "org_repo", RUNS_DIR: join(root, "runs"), STATE_DIR: join(root, "state"), TIRION_WORKDIR: root, OMEGA_MODEL: "test:model", PATH: process.env.PATH, ...extra });
const agents = { triage: async () => ({ decision: "safe", rationale: "ok" }), summarize: async () => "sum" };

test("configuration validates and defaults", () => {
  assert.throws(() => configuration({}), /SONARQUBE_PROJECT_KEY/);
  assert.throws(() => configuration({ SONARQUBE_PROJECT_KEY: "bad key!" }), /invalid characters/);
  assert.throws(() => configuration({ SONARQUBE_PROJECT_KEY: "k", WATCH_INTERVAL_MINUTES: "abc" }), /WATCH_INTERVAL_MINUTES/);
  const c = configuration({ SONARQUBE_PROJECT_KEY: "k", SONARQUBE_URL: "https://x/", MAX_RUNTIME_HOURS: "7", TIRION_ENABLED: "true" });
  assert.equal(c.sonarUrl, "https://x");
  assert.equal(c.maxRuntimeMs, 7 * 3_600_000);
  assert.equal(c.watchIntervalMs, 30 * 60_000);
  assert.equal(c.tirionEnabled, true);
  assert.equal(c.prGating, true);
  assert.equal(c.autoMerge, false);
  assert.equal(c.prWaitMs, 20 * 60_000);
  assert.equal(c.baseBranch, "main");
  assert.equal(configuration({ SONARQUBE_PROJECT_KEY: "k", PR_GATING: "false", AUTO_MERGE: "true", SONAR_PR_WAIT_MINUTES: "5" }).prGating, false);
  assert.ok(c.allowedRules.includes("javascript:S1128"));
});

test("validateEnvironment fails fast on missing key, workspace or Tirion binary", async () => {
  const root = await tempRoot();
  try {
    await validateEnvironment(configuration(envFor(root)), envFor(root));
    const bad = envFor(root, { OMEGA_MODEL: "openai:gpt-4o-mini", TIRION_ENABLED: "true", TIRION_BIN: "no-such-tirion", TIRION_WORKDIR: join(root, "missing") });
    await assert.rejects(validateEnvironment(configuration(bad), bad), (error) => /OPENAI_API_KEY/.test(error.message) && /TIRION_WORKDIR does not exist/.test(error.message) && /no-such-tirion/.test(error.message));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("run(): end to end with injected Sonar/Tirion/agents writes a handover; Tirion disabled -> human-review", async () => {
  const root = await tempRoot();
  try {
    const deps = { agents, fetchIssues: async () => [safeIssue], qualityGate: async () => ({ status: "OK" }) };
    const result = await run({ env: envFor(root), deps, now: new Date("2026-12-19T01:02:03.000Z") });
    assert.equal(result.state.runId, "2026-12-19T01-02-03.000Z");
    assert.equal(result.state.results[0].status, "human-review");
    assert.match(result.state.results[0].reason, /TIRION_ENABLED is not true/);
    assert.match(await readFile(result.state.reportPath, "utf8"), /Morning handover/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("run(): Tirion enabled uses the injected fix adapter", async () => {
  const root = await tempRoot();
  try {
    const deps = { agents, skipValidation: true, fetchIssues: async () => [safeIssue], qualityGate: async () => ({ status: "OK" }), applyFix: async () => ({ changedFiles: ["src/a.js"] }) };
    const result = await run({ env: envFor(root, { TIRION_ENABLED: "true" }), deps });
    assert.equal(result.state.results[0].status, "fix-ready");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("runWatchSession writes a continuous session log with heartbeats", async () => {
  const root = await tempRoot();
  try {
    const controller = new AbortController();
    const deps = { agents, fetchIssues: async () => [], qualityGate: async () => ({ status: "OK" }) };
    let sleeps = 0;
    const out = await runWatchSession({ env: envFor(root, { WATCH_INTERVAL_MINUTES: "0.001", HEARTBEAT_SECONDS: "1" }), deps, signal: controller.signal, sleep: async () => { sleeps += 1; if (sleeps >= 3) controller.abort(); } });
    assert.equal(out.reason, "signal");
    const dirs = await readdir(join(root, "runs"));
    const session = dirs.find((d) => d.startsWith("session-"));
    const lines = (await readFile(join(root, "runs", session, "steps.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(lines.some((l) => l.step === "heartbeat"));
    assert.ok(dirs.length >= 2); // session dir + at least one cycle run dir
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("main(): reports configuration errors with a non-zero exit code", async () => {
  const before = process.exitCode;
  const originalError = console.error;
  const messages = [];
  console.error = (m) => messages.push(m);
  try {
    await main([], {});
    assert.equal(process.exitCode, 1);
    assert.match(messages.join("\n"), /SONARQUBE_PROJECT_KEY/);
  } finally {
    console.error = originalError;
    process.exitCode = before;
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");
  }
});

test("PR-gated mode requires GITHUB_TOKEN and a git workspace with a GitHub remote", async () => {
  const root = await tempRoot();
  try {
    const fakeTirion = process.execPath;
    const env = envFor(root, { TIRION_ENABLED: "true", TIRION_BIN: fakeTirion });
    await assert.rejects(validateEnvironment(configuration(env), env), (e) => /GITHUB_TOKEN is required/.test(e.message) && /must be a git repository/.test(e.message));
    const local = envFor(root, { TIRION_ENABLED: "true", TIRION_BIN: fakeTirion, PR_GATING: "false" });
    await validateEnvironment(configuration(local), local);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("run(): PR mode end to end through injected PR gate (Tirion PR -> Sonar PR gate -> ready-to-merge)", async () => {
  const root = await tempRoot();
  try {
    const pr = { number: 3, url: "https://gh/pr/3", branch: "night-crew/I1-x", headSha: "abc", repo: "a/b", openedAt: new Date().toISOString() };
    const deps = { agents, skipValidation: true, fetchIssues: async () => [safeIssue], qualityGate: async () => ({ status: "OK" }), applyFix: async () => ({ changedFiles: ["f"], pr }), prGateStatus: async (p) => { assert.equal(p.pullRequest, 3); assert.equal(p.headSha, "abc"); return { state: "OK" }; } };
    const result = await run({ env: envFor(root, { TIRION_ENABLED: "true" }), deps });
    assert.equal(result.state.results[0].status, "ready-to-merge");
    const merged = await run({ env: envFor(root, { TIRION_ENABLED: "true", AUTO_MERGE: "true", GITHUB_TOKEN: "t" }), deps: { ...deps, mergePr: async (p) => { assert.equal(p.repo, "a/b"); return { merged: true }; } } });
    assert.equal(merged.state.results[0].status, "already-handled"); // ledger: not re-submitted on the next pass
  } finally { await rm(root, { recursive: true, force: true }); }
});
