import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export function createRunLogger(runDir, now = () => new Date()) {
  const logPath = join(runDir, "steps.jsonl");
  return async (step, details = {}) => {
    await mkdir(runDir, { recursive: true });
    const entry = { timestamp: now().toISOString(), step, ...details };
    await appendFile(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  };
}

export async function saveState(filePath, state) {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", flag: "w" });
  await rename(tempPath, filePath);
}

export async function loadState(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function writeReport(runDir, report) {
  await mkdir(runDir, { recursive: true });
  const path = join(runDir, "handover.md");
  await writeFile(path, report, "utf8");
  return path;
}
