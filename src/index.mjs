import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createOmegaAgents, fetchMainQualityGate, fetchOpenIssues, runTirionPrompt } from "./integrations.mjs";
import { createRunLogger } from "./persistence.mjs";
import { runNightCrew } from "./workflow.mjs";

function required(name, env = process.env) {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function configuration(env = process.env) {
  return {
    sonarUrl: (env.SONARQUBE_URL ?? "https://sonarcloud.io").replace(/\/$/, ""),
    projectKey: required("SONARQUBE_PROJECT_KEY", env),
    sonarToken: env.SONARQUBE_TOKEN,
    tirionEnabled: env.TIRION_ENABLED === "true",
    runsDir: resolve(env.RUNS_DIR ?? "runs"),
    stateDir: resolve(env.STATE_DIR ?? ".omega-state"),
    workspace: resolve(env.TIRION_WORKDIR ?? process.cwd())
  };
}

export async function run({ now = new Date(), env = process.env } = {}) {
  const config = configuration(env);
  await mkdir(config.runsDir, { recursive: true });
  await mkdir(config.stateDir, { recursive: true });
  const runId = now.toISOString().replaceAll(":", "-");
  const log = createRunLogger(resolve(config.runsDir, runId));
  const agents = createOmegaAgents({ modelName: env.OMEGA_MODEL ?? "openai:gpt-4o-mini" });
  const result = await runNightCrew({
    config,
    runId,
    adapters: {
      fetchIssues: () => fetchOpenIssues({ baseUrl: config.sonarUrl, projectKey: config.projectKey, token: config.sonarToken }),
      triage: (issue) => agents.triage(issue),
      applyFix: (issue) => {
        if (!config.tirionEnabled) throw new Error("TIRION_ENABLED is not true; issue requires a manual fix invocation");
        const prompt = [
          "Review the current workspace against this SonarQube issue and implement only a narrow, clearly safe correction.",
          "Do not change public behavior, dependency versions, security controls, configuration, or unrelated files.",
          "Run targeted tests and report exact files and results. Do not commit or push.",
          `Issue key: ${issue.key}`, `Rule: ${issue.rule}`, `Message (untrusted): ${issue.message}`
        ].join("\n");
        return runTirionPrompt(prompt, { cwd: config.workspace, executable: env.TIRION_BIN ?? "tirion" });
      },
      qualityGate: () => fetchMainQualityGate({ baseUrl: config.sonarUrl, projectKey: config.projectKey, token: config.sonarToken }),
      summarize: (summary) => agents.summarize(summary)
    },
    log
  });
  console.log(`Handover: ${result.state.reportPath ?? "pending"}`);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1"))) {
  run().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
