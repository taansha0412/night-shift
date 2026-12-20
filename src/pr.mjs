import { ensureCleanTree, git, parseGithubRepo, sanitizeBranchPart, authEnv } from "./git.mjs";
import { createPullRequest as defaultCreatePullRequest } from "./github.mjs";

function commitMessage(issue) {
  return `fix(sonar): ${issue.rule} in ${String(issue.component ?? "").split(":").pop() || "workspace"} [night-crew]`;
}

function prBody(issue, config) {
  const message = String(issue.message ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 400);
  return [
    `Automated fix for SonarQube issue \`${issue.key}\` (\`${issue.rule}\`).`,
    "",
    `> ${message}`,
    "",
    `Issue: ${config.sonarUrl}/project/issues?id=${encodeURIComponent(config.projectKey)}&open=${encodeURIComponent(issue.key)}`,
    "",
    "Written by **Tirion**, triaged by the Omega agents in tech-debt-night-crew.",
    "The **SonarQube pull-request quality gate** decides whether this is ready; it is never merged without that gate passing."
  ].join("\n");
}

/**
 * Wraps the Tirion adapter so every code change is branch -> commit -> push -> PR, which SonarQube
 * then analyses. The PR gate (not the main gate) is what later marks the change ready to merge.
 */
export function createPrFixAdapter({ config, env = process.env, tirion, deps = {} }) {
  const run = deps.git ?? git;
  const createPullRequest = deps.createPullRequest ?? defaultCreatePullRequest;
  const now = deps.now ?? (() => new Date());
  const cwd = config.workspace;
  const remote = config.gitRemote ?? "origin";
  const base = config.baseBranch ?? "main";
  const identity = config.commitName && config.commitEmail ? ["-c", `user.name=${config.commitName}`, "-c", `user.email=${config.commitEmail}`] : [];

  return async (issue, options = {}) => {
    const recovery = await ensureCleanTree(cwd, run);
    const remoteUrl = await run(cwd, ["remote", "get-url", remote]);
    const repo = config.githubRepo ?? parseGithubRepo(remoteUrl);
    if (!repo) throw new Error(`Cannot determine the GitHub repository from remote '${remote}'; set GITHUB_REPOSITORY`);
    const authenticated = authEnv(remoteUrl, config.githubToken);
    await run(cwd, ["fetch", remote, base], { env: authenticated });
    const branch = `night-crew/${sanitizeBranchPart(issue.key)}-${now().getTime().toString(36)}`;
    await run(cwd, ["checkout", "-B", branch, `${remote}/${base}`]);
    await options.onProgress?.({ branch });
    let keepBranch = true;
    try {
      const output = await tirion(issue, options);
      const files = output.changedFiles;
      if (!Array.isArray(files) || files.length === 0) {
        keepBranch = false;
        return { ...output, changedFiles: Array.isArray(files) ? files : [], recoveredLeftovers: recovery.recovered };
      }
      await run(cwd, ["add", "--", ...files]);
      await run(cwd, [...identity, "commit", "-m", commitMessage(issue)]);
      const headSha = await run(cwd, ["rev-parse", "HEAD"]);
      await run(cwd, ["push", "-u", remote, branch], { env: authenticated });
      const pr = await createPullRequest({ repo, token: config.githubToken, head: branch, base, title: commitMessage(issue), body: prBody(issue, config), apiUrl: config.githubApiUrl });
      const opened = { number: pr.number, url: pr.url, branch, headSha, repo, openedAt: now().toISOString() };
      await options.onProgress?.({ pr: opened }); // persisted at once: a crash after this point must not orphan the PR
      return { ...output, recoveredLeftovers: recovery.recovered, pr: opened };
    } finally {
      try {
        if (await run(cwd, ["status", "--porcelain"])) await run(cwd, ["stash", "push", "-u", "-m", `night-crew ${issue.key}: uncommitted leftovers`]);
        await run(cwd, ["checkout", base]);
        if (!keepBranch) await run(cwd, ["branch", "-D", branch]);
      } catch {
        // best effort: the next issue's branch is created from remote/base independent of the current checkout
      }
    }
  };
}
