import { mkdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TirionDisabledError } from "./errors.mjs";
import { git, parseGithubRepo } from "./git.mjs";
import { mergePullRequest } from "./github.mjs";
import { createOmegaAgents, createTirionAdapter, fetchMainQualityGate, fetchOpenIssues, fetchPullRequestGate, resolveExecutable } from "./integrations.mjs";
import { createPrFixAdapter } from "./pr.mjs";
import { createRunLogger } from "./persistence.mjs";
import { writeMorningReport } from "./report.mjs";
import { parseAllowedRules } from "./safety.mjs";
import { runWatch } from "./watch.mjs";
import { runNightCrew } from "./workflow.mjs";

const PROVIDER_KEYS = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY", google: "GEMINI_API_KEY" };

function positiveNumber(value, fallback, name) {
  if (value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${name} must be a non-negative number`);
  return number;
}

export function configuration(env = process.env) {
  const projectKey = env.SONARQUBE_PROJECT_KEY;
  if (!projectKey) throw new Error("Missing required environment variable: SONARQUBE_PROJECT_KEY");
  if (!/^[A-Za-z0-9_.:-]+$/.test(projectKey)) throw new Error("SONARQUBE_PROJECT_KEY contains invalid characters");
  return {
    sonarUrl: (env.SONARQUBE_URL ?? "https://sonarcloud.io").replace(/\/$/, ""),
    projectKey,
    sonarToken: env.SONARQUBE_TOKEN,
    sonarBranch: env.SONARQUBE_BRANCH || undefined,
    tirionEnabled: env.TIRION_ENABLED === "true",
    tirionBin: env.TIRION_BIN ?? "tirion",
    modelName: env.OMEGA_MODEL ?? "gemini:gemini-2.5-flash",
    allowedRules: parseAllowedRules(env.ALLOWED_RULES),
    runsDir: resolve(env.RUNS_DIR ?? "runs"),
    stateDir: resolve(env.STATE_DIR ?? ".omega-state"),
    workspace: resolve(env.TIRION_WORKDIR ?? process.cwd()),
    prGating: env.PR_GATING !== "false",
    autoMerge: env.AUTO_MERGE === "true",
    githubToken: env.GITHUB_TOKEN,
    githubRepo: env.GITHUB_REPOSITORY,
    githubApiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, ""),
    gitRemote: env.GIT_REMOTE ?? "origin",
    baseBranch: env.BASE_BRANCH ?? "main",
    commitName: env.GIT_COMMIT_NAME,
    commitEmail: env.GIT_COMMIT_EMAIL,
    prWaitMs: positiveNumber(env.SONAR_PR_WAIT_MINUTES, 20, "SONAR_PR_WAIT_MINUTES") * 60_000,
    prPollMs: Math.max(1, positiveNumber(env.SONAR_POLL_SECONDS, 30, "SONAR_POLL_SECONDS")) * 1000,
    watchIntervalMs: positiveNumber(env.WATCH_INTERVAL_MINUTES, 30, "WATCH_INTERVAL_MINUTES") * 60_000,
    heartbeatMs: Math.max(1, positiveNumber(env.HEARTBEAT_SECONDS, 60, "HEARTBEAT_SECONDS")) * 1000,
    maxRuntimeMs: positiveNumber(env.MAX_RUNTIME_HOURS, 0, "MAX_RUNTIME_HOURS") * 3_600_000
  };
}

/** Fail fast, before any state is touched. */
export async function validateEnvironment(config, env = process.env) {
  const problems = [];
  const provider = config.modelName.split(":")[0];
  const keyName = PROVIDER_KEYS[provider];
  if (keyName && !env[keyName]) problems.push(`${keyName} is required for model ${config.modelName}`);
  try {
    if (!(await stat(config.workspace)).isDirectory()) problems.push(`TIRION_WORKDIR is not a directory: ${config.workspace}`);
  } catch {
    problems.push(`TIRION_WORKDIR does not exist: ${config.workspace}`);
  }
  if (config.tirionEnabled && !(await resolveExecutable(config.tirionBin, env))) problems.push(`TIRION_ENABLED=true but '${config.tirionBin}' was not found on PATH`);
  if (config.tirionEnabled && config.prGating) {
    if (!config.githubToken) problems.push("GITHUB_TOKEN is required for PR-gated mode (Tirion fixes are opened as pull requests); set PR_GATING=false for local mode");
    try {
      const remoteUrl = await git(config.workspace, ["remote", "get-url", config.gitRemote]);
      if (!config.githubRepo && !parseGithubRepo(remoteUrl)) problems.push(`cannot derive owner/repo from remote '${config.gitRemote}' (${remoteUrl}); set GITHUB_REPOSITORY`);
    } catch {
      problems.push(`TIRION_WORKDIR must be a git repository with a '${config.gitRemote}' remote for PR-gated mode`);
    }
  }
  if (problems.length) throw new Error(`Configuration problems:\n- ${problems.join("\n- ")}`);
}

function buildAdapters(config, env, deps, agents) {
  const tirion = createTirionAdapter({ projectKey: config.projectKey, executable: config.tirionBin, cwd: config.workspace, env });
  const applyViaTirion = config.prGating ? createPrFixAdapter({ config: { ...config, projectKey: config.projectKey }, env, tirion }) : tirion;
  const sonar = { baseUrl: config.sonarUrl, projectKey: config.projectKey, token: config.sonarToken };
  return {
    fetchIssues: () => (deps.fetchIssues ?? fetchOpenIssues)({ baseUrl: config.sonarUrl, projectKey: config.projectKey, token: config.sonarToken, branch: config.sonarBranch }),
    triage: (issue) => agents.triage(issue),
    applyFix: (issue, options) => {
      if (!config.tirionEnabled) throw new TirionDisabledError();
      return (deps.applyFix ?? applyViaTirion)(issue, options);
    },
    qualityGate: () => (deps.qualityGate ?? fetchMainQualityGate)({ baseUrl: config.sonarUrl, projectKey: config.projectKey, token: config.sonarToken, branch: config.sonarBranch }),
    prGateStatus: (pr) => (deps.prGateStatus ?? fetchPullRequestGate)({ ...sonar, pullRequest: pr.number, headSha: pr.headSha }),
    mergePr: config.autoMerge ? (pr) => (deps.mergePr ?? mergePullRequest)({ repo: pr.repo, token: config.githubToken, number: pr.number, sha: pr.headSha, apiUrl: config.githubApiUrl }) : undefined,
    sleep: deps.sleep,
    summarize: (summary) => agents.summarize(summary)
  };
}

async function prepare({ env, deps }) {
  const config = configuration(env);
  if (!deps.skipValidation) await validateEnvironment(config, env);
  await mkdir(config.runsDir, { recursive: true });
  await mkdir(config.stateDir, { recursive: true });
  const agents = deps.agents ?? createOmegaAgents({ modelName: config.modelName });
  return { config, adapters: buildAdapters(config, env, deps, agents) };
}

/** The report is a convenience: it must never be able to break a run. */
async function refreshMorningReport(runsDir) {
  try {
    await writeMorningReport(runsDir);
  } catch (error) {
    console.error(`Morning report could not be written: ${error.message}`);
  }
}

export async function run({ now = new Date(), env = process.env, deps = {}, signal } = {}) {
  const { config, adapters } = await prepare({ env, deps });
  const result = await runNightCrew({ config, runId: now.toISOString().replaceAll(":", "-"), adapters, signal });
  await refreshMorningReport(config.runsDir);
  console.log(result.stopped ? "Stopped gracefully; progress is saved." : `Handover: ${result.state.reportPath ?? "pending"}`);
  return result;
}

export async function runWatchSession({ env = process.env, deps = {}, signal, sleep } = {}) {
  const { config, adapters } = await prepare({ env, deps });
  const sessionId = `session-${new Date().toISOString().replaceAll(":", "-")}`;
  const log = createRunLogger(resolve(config.runsDir, sessionId));
  const outcome = await runWatch({
    log, signal, sleep,
    intervalMs: config.watchIntervalMs, heartbeatMs: config.heartbeatMs, maxRuntimeMs: config.maxRuntimeMs,
    runCycle: async () => {
      const result = await runNightCrew({ config, runId: new Date().toISOString().replaceAll(":", "-"), adapters, signal });
      await refreshMorningReport(config.runsDir); // up to date even if the process is killed later
      return result;
    }
  });
  await refreshMorningReport(config.runsDir); // final report includes the watch-stopped line
  return outcome;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const controller = new AbortController();
  let signals = 0;
  const onSignal = (name) => () => {
    signals += 1;
    if (signals > 1) process.exit(130);
    console.error(`${name} received: finishing safely (progress is checkpointed). Press again to force quit.`);
    controller.abort();
  };
  process.on("SIGINT", onSignal("SIGINT"));
  process.on("SIGTERM", onSignal("SIGTERM"));
  try {
    if (argv.includes("--watch")) await runWatchSession({ env, signal: controller.signal });
    else await run({ env, signal: controller.signal });
  } catch (error) {
    if (error?.name === "InterruptedError") {
      console.error("Interrupted while Tirion was running; the next start will mark that issue for human review.");
      process.exitCode = 130;
    } else {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
