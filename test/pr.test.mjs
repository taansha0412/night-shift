import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { WorkspaceNotCleanError } from "../src/errors.mjs";
import { authEnv, ensureCleanTree, git, parseGithubRepo, sanitizeBranchPart } from "../src/git.mjs";
import { createPullRequest, mergePullRequest } from "../src/github.mjs";
import { fetchPullRequestGate } from "../src/integrations.mjs";
import { createPrFixAdapter } from "../src/pr.mjs";
import { tempRoot } from "./helpers.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const sh = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

async function setupRepo(root) {
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, work]);
  sh(work, "checkout", "-q", "-b", "main");
  await mkdir(join(work, "src"));
  await writeFile(join(work, "src", "a.js"), "import x from 'x';\nexport const a = 1;\n");
  sh(work, "add", ".");
  sh(work, "-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-qm", "init");
  sh(work, "push", "-q", "-u", "origin", "main");
  return { remote, work };
}

test("git helpers", () => {
  assert.equal(parseGithubRepo("https://github.com/acme/widgets.git"), "acme/widgets");
  assert.equal(parseGithubRepo("git@github.com:acme/widgets"), "acme/widgets");
  assert.equal(parseGithubRepo("/tmp/x.git"), null);
  assert.equal(sanitizeBranchPart("AY:abc/12 ??"), "AY-abc-12");
  assert.equal(sanitizeBranchPart("///"), "issue");
  assert.deepEqual(authEnv("git@github.com:a/b.git", "t"), {});
  assert.deepEqual(authEnv("https://github.com/a/b.git", ""), {});
  const env = authEnv("https://github.com/a/b.git", "tok");
  assert.match(env.GIT_CONFIG_VALUE_0, /^AUTHORIZATION: basic /);
  assert.ok(!JSON.stringify(env).includes("tok\""));
});

test("GitHub client creates and merges PRs, and surfaces API errors without the token", async () => {
  let seen;
  const pr = await createPullRequest({ repo: "a/b", token: "SECRET-TOKEN", head: "h", base: "main", title: "t", body: "b", fetchImpl: async (url, init) => { seen = { url, init }; return json({ number: 7, html_url: "https://gh/pr/7" }, 201); } });
  assert.deepEqual(pr, { number: 7, url: "https://gh/pr/7" });
  assert.equal(seen.url, "https://api.github.com/repos/a/b/pulls");
  assert.equal(JSON.parse(seen.init.body).head, "h");
  await assert.rejects(createPullRequest({ repo: "a/b", token: "SECRET-TOKEN", head: "h", base: "m", title: "t", body: "b", fetchImpl: async () => json({ message: "Validation Failed" }, 422) }), (e) => /422/.test(e.message) && /Validation Failed/.test(e.message) && !/SECRET-TOKEN/.test(e.message));
  await assert.rejects(createPullRequest({ repo: "a/b", token: "t", head: "h", base: "m", title: "t", body: "b", fetchImpl: async () => json({}, 201) }), /no pull request number/);
  let mergeBody;
  const merged = await mergePullRequest({ repo: "a/b", token: "t", number: 7, sha: "abc", fetchImpl: async (url, init) => { mergeBody = JSON.parse(init.body); return json({ merged: true, sha: "def" }); } });
  assert.deepEqual(mergeBody, { sha: "abc", merge_method: "squash" });
  assert.equal(merged.merged, true);
  await assert.rejects(mergePullRequest({ repo: "a/b", token: "t", number: 7, sha: "abc", fetchImpl: async () => new Response("nope", { status: 409 }) }), /409/);
});

test("SonarQube PR gate: pending until analysed for THIS commit, then OK/ERROR with failed conditions", async () => {
  const base = { baseUrl: "https://sonarcloud.io", projectKey: "k", pullRequest: 7, headSha: "abc" };
  const make = (list, status) => async (url) => (url.pathname.endsWith("/list") ? json({ pullRequests: list }) : json({ projectStatus: status }));
  assert.equal((await fetchPullRequestGate({ ...base, fetchImpl: make([], {}) })).state, "pending");
  assert.equal((await fetchPullRequestGate({ ...base, fetchImpl: make([{ key: "7" }], {}) })).state, "pending"); // no analysisDate
  assert.equal((await fetchPullRequestGate({ ...base, fetchImpl: make([{ key: "7", analysisDate: "x", commit: { sha: "old" } }], { status: "OK" }) })).state, "pending");
  assert.equal((await fetchPullRequestGate({ ...base, fetchImpl: make([{ key: "7", analysisDate: "x", commit: { sha: "abc" } }], { status: "OK" }) })).state, "OK");
  const failed = await fetchPullRequestGate({ ...base, fetchImpl: make([{ key: "7", analysisDate: "x" }], { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "50" }, { status: "OK", metricKey: "m" }] }) });
  assert.equal(failed.state, "ERROR");
  assert.deepEqual(failed.failedConditions, ["new_coverage LT 80 (actual 50)"]);
  assert.equal((await fetchPullRequestGate({ ...base, fetchImpl: make([{ key: "7", analysisDate: "x" }], { status: "NONE" }) })).state, "UNKNOWN");
  let url;
  await fetchPullRequestGate({ ...base, fetchImpl: async (u) => { url = u; return u.pathname.endsWith("/list") ? json({ pullRequests: [{ key: "7", analysisDate: "x" }] }) : json({ projectStatus: { status: "OK" } }); } });
  assert.equal(url.searchParams.get("pullRequest"), "7");
});

test("ensureCleanTree: clean ok, human's dirty work refused, own crashed night-crew branch stashed", async () => {
  const root = await tempRoot();
  try {
    const { work } = await setupRepo(root);
    assert.deepEqual(await ensureCleanTree(work), { recovered: false });
    await writeFile(join(work, "src", "a.js"), "human edit\n");
    await assert.rejects(ensureCleanTree(work), WorkspaceNotCleanError);
    sh(work, "checkout", "--", ".");
    sh(work, "checkout", "-q", "-b", "night-crew/old-crash");
    await writeFile(join(work, "src", "a.js"), "half done\n");
    const recovered = await ensureCleanTree(work);
    assert.equal(recovered.recovered, true);
    assert.equal(sh(work, "status", "--porcelain"), "");
    assert.match(sh(work, "stash", "list"), /night-crew recovery/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function adapterFor(work, overrides = {}) {
  const prs = [];
  const adapter = createPrFixAdapter({
    config: { workspace: work, projectKey: "org_repo", sonarUrl: "https://sonarcloud.io", githubToken: "t", githubRepo: "acme/widgets", gitRemote: "origin", baseBranch: "main", commitName: "Night Crew", commitEmail: "crew@example.com" },
    tirion: overrides.tirion ?? (async () => { await writeFile(join(work, "src", "a.js"), "export const a = 1;\n"); return { stdoutTail: "ok", stderrTail: "", changedFiles: ["src/a.js"] }; }),
    deps: { createPullRequest: async (args) => { prs.push(args); return { number: 12, url: "https://gh/pr/12" }; }, now: () => new Date("2026-12-20T00:00:00Z") }
  });
  return { adapter, prs };
}
const issue = { key: "AY-1", rule: "javascript:S1128", message: "Remove this unused import.", component: "org_repo:src/a.js" };

test("PR adapter (real git + bare remote): branch from origin/main, Tirion edit committed, pushed, PR opened, workspace restored", async () => {
  const root = await tempRoot();
  try {
    const { remote, work } = await setupRepo(root);
    const { adapter, prs } = adapterFor(work);
    const progress = [];
    const out = await adapter(issue, { onProgress: async (p) => progress.push(p) });
    assert.match(progress[0].branch, /^night-crew\/AY-1-/);
    assert.equal(progress[1].pr.number, 12);
    assert.deepEqual(out.changedFiles, ["src/a.js"]);
    assert.equal(out.pr.number, 12);
    assert.match(out.pr.branch, /^night-crew\/AY-1-/);
    assert.equal(out.pr.repo, "acme/widgets");
    assert.equal(prs[0].head, out.pr.branch);
    assert.equal(prs[0].base, "main");
    assert.match(prs[0].title, /javascript:S1128 in src\/a\.js/);
    assert.match(prs[0].body, /never merged without that gate passing/);
    // pushed to the remote, commit sha matches what we report, content is the fix
    assert.equal(sh(remote, "rev-parse", out.pr.branch), out.pr.headSha);
    assert.equal(sh(remote, "show", `${out.pr.branch}:src/a.js`), "export const a = 1;");
    assert.equal(sh(work, "log", "-1", "--format=%an <%ae>", out.pr.branch), "Night Crew <crew@example.com>");
    // workspace back on a clean main, main itself untouched
    assert.equal(sh(work, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(sh(work, "status", "--porcelain"), "");
    assert.equal(sh(remote, "show", "main:src/a.js"), "import x from 'x';\nexport const a = 1;");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("PR adapter: Tirion that changes nothing opens no PR and leaves no branch", async () => {
  const root = await tempRoot();
  try {
    const { work } = await setupRepo(root);
    const { adapter, prs } = adapterFor(work, { tirion: async () => ({ stdoutTail: "", stderrTail: "", changedFiles: [] }) });
    const out = await adapter(issue, {});
    assert.deepEqual(out.changedFiles, []);
    assert.equal(out.pr, undefined);
    assert.equal(prs.length, 0);
    assert.equal(sh(work, "branch", "--list", "night-crew/*"), "");
    assert.equal(sh(work, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("PR adapter: a Tirion failure stashes leftovers (never deletes work) and returns to main", async () => {
  const root = await tempRoot();
  try {
    const { work } = await setupRepo(root);
    const { adapter } = adapterFor(work, { tirion: async () => { await writeFile(join(work, "src", "a.js"), "half\n"); throw new Error("tirion crashed"); } });
    await assert.rejects(adapter(issue, {}), /tirion crashed/);
    assert.equal(sh(work, "status", "--porcelain"), "");
    assert.equal(sh(work, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.match(sh(work, "stash", "list"), /AY-1: uncommitted leftovers/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("PR adapter refuses a human's dirty workspace and a remote it cannot map to GitHub", async () => {
  const root = await tempRoot();
  try {
    const { work } = await setupRepo(root);
    await writeFile(join(work, "src", "a.js"), "human edit\n");
    await assert.rejects(adapterFor(work).adapter(issue, {}), WorkspaceNotCleanError);
    sh(work, "checkout", "--", ".");
    const noRepo = createPrFixAdapter({ config: { workspace: work, projectKey: "k", sonarUrl: "x", githubToken: "t" }, tirion: async () => ({}), deps: {} });
    await assert.rejects(noRepo(issue, {}), /GITHUB_REPOSITORY/);
    assert.equal(await git(work, ["status", "--porcelain"]), "");
  } finally { await rm(root, { recursive: true, force: true }); }
});
