import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const safeIssue = { key: "A1", rule: "javascript:S1128", type: "CODE_SMELL", severity: "MINOR", message: "Remove this unused import.", component: "org_repo:src/a.js", line: 3 };
export const stateFile = (stateDir, projectKey) => join(stateDir, `${createHash("sha256").update(projectKey).digest("hex")}.json`);
export const tempRoot = () => mkdtemp(join(tmpdir(), "night-crew-"));
export const baseAdapters = (overrides = {}) => ({
  fetchIssues: async () => [],
  triage: async () => ({ decision: "safe", rationale: "mechanical" }),
  applyFix: async () => ({ stdoutTail: "ok", stderrTail: "", changedFiles: ["src/a.js"] }),
  qualityGate: async () => ({ status: "OK" }),
  summarize: async () => "summary",
  ...overrides
});
export const configFor = (root, extra = {}) => ({ projectKey: "public-project", runsDir: join(root, "runs"), stateDir: join(root, "state"), ...extra });
