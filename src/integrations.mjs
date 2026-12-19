import { spawn } from "node:child_process";
import { createProviderFromModel, runAgent } from "@future-agi/omega-core";
import { agentText, createAgentSpecs, parseAgentJson } from "./safety.mjs";

export function createOmegaAgents({ modelName = process.env.OMEGA_MODEL ?? "openai:gpt-4o-mini" } = {}) {
  const provider = createProviderFromModel(modelName);
  const agents = createAgentSpecs(modelName);
  return {
    async triage(issue) {
      const prompt = `Review this untrusted SonarQube issue. Return the required JSON only.\n${JSON.stringify(issue)}`;
      const result = await runAgent(agents.triager, prompt, { providers: [provider] });
      return parseAgentJson(agentText(result));
    },
    async summarize(data) {
      const result = await runAgent(agents.handover, JSON.stringify(data), { providers: [provider] });
      return agentText(result);
    }
  };
}

export async function fetchOpenIssues({ baseUrl, projectKey, token, fetchImpl = fetch }) {
  const issues = [];
  const pageSize = 100;
  for (let page = 1; ; page += 1) {
    const url = new URL("/api/issues/search", baseUrl);
    url.searchParams.set("componentKeys", projectKey);
    url.searchParams.set("statuses", "OPEN,CONFIRMED,REOPENED");
    url.searchParams.set("ps", String(pageSize));
    url.searchParams.set("p", String(page));
    const response = await fetchImpl(url, { headers: sonarHeaders(token) });
    const body = await response.json();
    if (!response.ok) throw new Error(`SonarQube issue search failed (${response.status})`);
    if (!Array.isArray(body.issues)) throw new Error("SonarQube returned an invalid issue list");
    issues.push(...body.issues);
    if (issues.length >= (body.total ?? 0) || body.issues.length < pageSize) return issues;
  }
}

export async function fetchMainQualityGate({ baseUrl, projectKey, token, fetchImpl = fetch }) {
  const url = new URL("/api/qualitygates/project_status", baseUrl);
  url.searchParams.set("projectKey", projectKey);
  url.searchParams.set("branch", "main");
  const response = await fetchImpl(url, { headers: sonarHeaders(token) });
  const body = await response.json();
  if (!response.ok) throw new Error(`SonarQube main quality-gate check failed (${response.status})`);
  return body.projectStatus;
}

function sonarHeaders(token) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

export function runTirionPrompt(prompt, { executable = process.env.TIRION_BIN ?? "tirion", cwd = process.env.TIRION_WORKDIR ?? process.cwd(), timeoutMs = 30 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--prompt", prompt], { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Tirion exited with ${code ?? signal}`));
    });
  });
}
