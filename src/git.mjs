import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { WorkspaceNotCleanError } from "./errors.mjs";

const execFileAsync = promisify(execFile);

export async function git(cwd, args, { env } = {}) {
  const { stdout } = await execFileAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env }, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

export function sanitizeBranchPart(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60) || "issue";
}

export function parseGithubRepo(remoteUrl) {
  const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(remoteUrl ?? "").trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** HTTPS remotes authenticate via git's env-based config (the token never appears in argv, URLs or logs). */
export function authEnv(remoteUrl, token) {
  if (!token || !/^https:\/\//i.test(remoteUrl ?? "")) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` };
}

/**
 * Leftovers from OUR OWN crashed run (dirty tree on a night-crew/* branch) are stashed, never deleted.
 * Anything else dirty is the human's work: refuse to touch it.
 */
export async function ensureCleanTree(cwd, run = git) {
  const dirty = await run(cwd, ["status", "--porcelain"]);
  if (!dirty) return { recovered: false };
  const current = await run(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!current.startsWith("night-crew/")) throw new WorkspaceNotCleanError();
  await run(cwd, ["stash", "push", "-u", "-m", `night-crew recovery of ${current}`]);
  return { recovered: true, branch: current };
}
