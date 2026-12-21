import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { collectNight, formatDuration, headline, renderHtml, renderMarkdown, writeMorningReport } from "../src/report.mjs";
import { tempRoot } from "./helpers.mjs";

const at = (iso, step, extra = {}) => JSON.stringify({ timestamp: iso, step, ...extra });
async function logDir(root, name, lines) {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, "steps.jsonl"), `${lines.join("\n")}\n`);
}
const results1 = [
  { issueKey: "A1", status: "ready-to-merge", reason: "SonarQube gate passed", rule: "javascript:S1128", file: "src/a.js", pr: { number: 3, url: "https://github.com/o/r/pull/3" } },
  { issueKey: "A2", status: "failed", reason: "SonarQube PR gate ERROR: new_coverage LT 80", rule: "javascript:S1481", file: "src/b.js", pr: { number: 4, url: "https://github.com/o/r/pull/4" } },
  { issueKey: "A3", status: "human-review", reason: "<script>alert(1)</script> rule is not on the strict allowlist", rule: "javascript:S2068", file: "src/c.js" }
];

async function fixture(root) {
  await logDir(root, "session-1", [at("2026-12-20T22:00:00Z", "watch-started"), at("2026-12-20T22:30:00Z", "heartbeat"), at("2026-12-21T03:00:00Z", "watch-started"), at("2026-12-21T05:00:00Z", "watch-stopped")]);
  await logDir(root, "run-1", [
    at("2026-12-20T22:00:01Z", "run-started"), at("2026-12-20T22:01:00Z", "tirion-submission-started"), at("2026-12-20T22:01:30Z", "tirion-progress", { pr: 3 }),
    at("2026-12-20T22:10:00Z", "pr-gate-resolved", { status: "ready-to-merge" }), at("2026-12-20T22:11:00Z", "pr-gate-resolved", { status: "failed" }),
    at("2026-12-20T22:12:00Z", "run-summary", { projectKey: "org_repo", qualityGate: "OK", summary: "Three issues handled.\nTwo PRs.", results: results1 })
  ]);
  await logDir(root, "run-2", [
    at("2026-12-21T03:00:05Z", "run-started"), at("2026-12-21T03:00:09Z", "run-resumed"),
    at("2026-12-21T03:01:00Z", "run-summary", { projectKey: "org_repo", qualityGate: "OK", results: [{ issueKey: "A1", status: "already-handled", reason: "x" }, { issueKey: "A9", status: "already-handled", reason: "y" }, { issueKey: "A2", status: "merged", reason: "retried and merged", file: "src/b.js", pr: { number: 5, url: "javascript:alert(1)" } }] })
  ]);
  await logDir(root, "run-3", [at("2026-12-21T04:50:00Z", "run-started")]);
}

test("collects the whole night from the real logs: later results win, already-handled is counted not listed", async () => {
  const root = await tempRoot();
  try {
    await fixture(root);
    const data = await collectNight(root);
    assert.equal(data.projectKey, "org_repo");
    assert.equal(data.spanMs, 7 * 3600_000);
    assert.equal(data.runs, 3);
    assert.equal(data.incompleteRuns, 1);
    assert.equal(data.processStarts, 2);
    assert.equal(data.resumes, 1);
    assert.equal(data.tirionRuns, 1);
    assert.deepEqual(data.items.map((i) => i.issueKey), ["A1", "A3", "A2"]); // chronological by last real result
    assert.equal(data.items.find((i) => i.issueKey === "A2").status, "merged"); // retried later
    assert.equal(data.items.find((i) => i.issueKey === "A1").status, "ready-to-merge"); // 'already-handled' did not overwrite it
    assert.equal(data.alreadyHandledEarlier, 1); // A9 only
    assert.deepEqual(data.markers.map((m) => m.kind).sort(), ["failed", "pr", "ready", "restart", "restart"]);
    assert.equal(data.mainGate, "OK");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("headline is plain language and counts correctly", () => {
  assert.equal(headline({ items: [1], counts: { "ready-to-merge": 1 } }), "1 change is ready for you to merge.");
  assert.equal(headline({ items: [1], counts: { "ready-to-merge": 3, failed: 1, "human-review": 2 } }), "3 changes are ready for you to merge; 1 change failed; 2 issues need a human look.");
  assert.equal(headline({ items: [], counts: {} }), "No eligible issues came up overnight.");
  assert.equal(headline({ items: [1], counts: { "no-change": 1 } }), "Nothing needs you this morning.");
  assert.equal(formatDuration(25 * 60_000), "25 min");
  assert.equal(formatDuration(7 * 3600_000 + 5 * 60_000), "7 h 05 min");
});

test("HTML is self-contained, escapes untrusted text, and refuses non-http links", async () => {
  const root = await tempRoot();
  try {
    await fixture(root);
    const html = renderHtml(await collectNight(root), { timeZone: "UTC", generatedAt: new Date("2026-12-21T05:01:00Z") });
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.ok(!html.includes("javascript:alert(1)"));
    assert.ok(html.includes('href="https://github.com/o/r/pull/3"'));
    assert.ok(!/(src|href)="https?:\/\/(?!github\.com)/.test(html)); // no external assets
    assert.ok(!/<link |<script|@import|gradient|backdrop-filter/.test(html));
    assert.match(html, /Morning report/);
    assert.match(html, /Needs you/);
    assert.match(html, /7 h 00 min/);
    assert.match(html, /<svg/);
    assert.match(html, /Three issues handled\.<br>Two PRs\./);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Markdown mirrors the report", async () => {
  const root = await tempRoot();
  try {
    await fixture(root);
    const md = renderMarkdown(await collectNight(root), { timeZone: "UTC", generatedAt: new Date("2026-12-21T05:01:00Z") });
    assert.match(md, /^# Morning report — org_repo/);
    assert.match(md, /## Needs you/);
    assert.match(md, /\[PR #3\]\(https:\/\/github\.com\/o\/r\/pull\/3\)/);
    assert.match(md, /\| Time \| Issue \| Result \| PR \|/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("empty runs dir and torn log lines are handled; files are written", async () => {
  const root = await tempRoot();
  try {
    const empty = await writeMorningReport(join(root, "nothing-yet"), { timeZone: "UTC" });
    assert.match(await readFile(empty.htmlPath, "utf8"), /No runs recorded yet/);
    await mkdir(join(root, "r"), { recursive: true });
    await writeFile(join(root, "r", "steps.jsonl"), `${at("2026-12-21T01:00:00Z", "run-started")}\n{"timestamp":"2026-12-21T01:0`);
    const { htmlPath, mdPath } = await writeMorningReport(root, { timeZone: "UTC" });
    assert.match(await readFile(htmlPath, "utf8"), /No eligible issues came up overnight/);
    assert.match(await readFile(mdPath, "utf8"), /Morning report/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("each row shows when that issue was actually handled, not when the summary was written", async () => {
  const root = await tempRoot();
  try {
    await logDir(root, "run-1", [
      at("2026-12-21T01:00:00Z", "run-started"),
      at("2026-12-21T01:05:00Z", "allowlist-rejected", { issueKey: "X1" }),
      at("2026-12-21T02:10:00Z", "pr-gate-resolved", { issueKey: "X2", status: "ready-to-merge" }),
      at("2026-12-21T03:00:00Z", "run-summary", { results: [{ issueKey: "X1", status: "human-review", reason: "r" }, { issueKey: "X2", status: "ready-to-merge", reason: "r" }, { issueKey: "X3", status: "no-change", reason: "r" }] })
    ]);
    const times = Object.fromEntries((await collectNight(root)).items.map((i) => [i.issueKey, new Date(i.at).toISOString().slice(11, 16)]));
    assert.deepEqual(times, { X1: "01:05", X2: "02:10", X3: "03:00" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
