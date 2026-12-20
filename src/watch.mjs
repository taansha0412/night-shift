import { defaultSleep } from "./sleep.mjs";

/**
 * Long-running supervisor: runs a cycle, idles with real heartbeat log lines, repeats.
 * Heartbeats are genuine liveness records (timestamp, uptime, cycles done) - not synthetic work.
 */
export async function runWatch({ runCycle, log, intervalMs, heartbeatMs, maxRuntimeMs = 0, signal, sleep = defaultSleep, now = () => Date.now() }) {
  const started = now();
  let cycles = 0;
  const expired = () => maxRuntimeMs > 0 && now() - started >= maxRuntimeMs;
  const uptimeSeconds = () => Math.round((now() - started) / 1000);
  await log("watch-started", { pid: process.pid, intervalMs, heartbeatMs, maxRuntimeMs });
  let reason = "stopped";
  while (true) {
    if (signal?.aborted) { reason = "signal"; break; }
    if (expired()) { reason = "max-runtime-reached"; break; }
    cycles += 1;
    await log("cycle-started", { cycle: cycles, uptimeSeconds: uptimeSeconds() });
    try {
      const outcome = await runCycle();
      await log("cycle-finished", { cycle: cycles, phase: outcome?.state?.phase, stopped: Boolean(outcome?.stopped) });
    } catch (error) {
      if (error?.name === "InterruptedError") { reason = "interrupted"; break; }
      await log("cycle-failed", { cycle: cycles, error: error.message });
    }
    const wakeAt = now() + intervalMs;
    while (!signal?.aborted && !expired() && now() < wakeAt) {
      await sleep(Math.max(0, Math.min(heartbeatMs, wakeAt - now())), signal);
      if (signal?.aborted) break;
      await log("heartbeat", { uptimeSeconds: uptimeSeconds(), cycles });
    }
  }
  await log("watch-stopped", { reason, cycles, uptimeSeconds: uptimeSeconds() });
  return { cycles, reason };
}
