import { appendFile, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export function createRunLogger(runDir, { now = () => new Date(), fileName = "steps.jsonl" } = {}) {
  const logPath = join(runDir, fileName);
  return async (step, details = {}) => {
    await mkdir(runDir, { recursive: true });
    const entry = { timestamp: now().toISOString(), step, ...details };
    await appendFile(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  };
}

async function syncDirectory(dir) {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is not supported on every platform (e.g. Windows); best effort.
  }
}

/** Atomic + durable write: temp file, fsync, rename, fsync directory. */
export async function saveState(filePath, state) {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  const handle = await open(tempPath, "w");
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, filePath);
  await syncDirectory(dirname(filePath));
}

export async function loadState(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Like loadState, but a corrupt file is moved aside instead of blocking every future run. */
export async function loadStateOrQuarantine(filePath, now = () => Date.now()) {
  try {
    return { state: await loadState(filePath), quarantinedTo: null };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const quarantinedTo = `${filePath}.corrupt-${now()}`;
    await rename(filePath, quarantinedTo);
    return { state: null, quarantinedTo };
  }
}

export async function writeReport(runDir, report) {
  await mkdir(runDir, { recursive: true });
  const path = join(runDir, "handover.md");
  await writeFile(path, report, "utf8");
  return path;
}

function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Exclusive run lock with stale-lock recovery. Returns an async release function. */
export async function acquireLock(lockPath, { pid = process.pid, isAlive = defaultIsAlive } = {}) {
  await mkdir(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(JSON.stringify({ pid, startedAt: new Date().toISOString() }));
      } finally {
        await handle.close();
      }
      return async () => { await rm(lockPath, { force: true }); };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let holder = null;
      try {
        holder = JSON.parse(await readFile(lockPath, "utf8"));
      } catch {
        holder = null;
      }
      if (holder?.pid && isAlive(holder.pid)) {
        throw new Error(`Another run is active (pid ${holder.pid}); refusing to start a second one`);
      }
      await rm(lockPath, { force: true }); // stale lock from a killed process
    }
  }
  throw new Error("Could not acquire the run lock");
}
