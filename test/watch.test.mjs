import assert from "node:assert/strict";
import test from "node:test";
import { runWatch } from "../src/watch.mjs";

function harness() {
  let t = 0;
  const entries = [];
  return { entries, now: () => t, sleep: async (ms) => { t += ms; }, log: async (step, d) => { entries.push({ step, ...d }); } };
}

test("watch loops cycles with heartbeats until max runtime", async () => {
  const h = harness();
  let cycles = 0;
  const out = await runWatch({ runCycle: async () => { cycles += 1; return { state: { phase: "complete" } }; }, log: h.log, intervalMs: 600, heartbeatMs: 200, maxRuntimeMs: 2000, now: h.now, sleep: h.sleep });
  assert.equal(out.reason, "max-runtime-reached");
  assert.ok(cycles >= 3);
  assert.equal(h.entries.filter((e) => e.step === "heartbeat").length >= 6, true);
  assert.equal(h.entries[0].step, "watch-started");
  assert.equal(h.entries.at(-1).step, "watch-stopped");
});

test("a failing cycle is logged and the watcher keeps going", async () => {
  const h = harness();
  let n = 0;
  await runWatch({ runCycle: async () => { n += 1; if (n === 1) throw new Error("sonar down"); return { state: { phase: "complete" } }; }, log: h.log, intervalMs: 100, heartbeatMs: 100, maxRuntimeMs: 450, now: h.now, sleep: h.sleep });
  assert.ok(h.entries.some((e) => e.step === "cycle-failed" && e.error === "sonar down"));
  assert.ok(h.entries.some((e) => e.step === "cycle-finished"));
});

test("abort signal stops the watcher; InterruptedError ends it cleanly", async () => {
  const h = harness();
  const controller = new AbortController();
  const out = await runWatch({ runCycle: async () => { controller.abort(); return { state: { phase: "triaging" }, stopped: true }; }, log: h.log, intervalMs: 100, heartbeatMs: 100, signal: controller.signal, now: h.now, sleep: h.sleep });
  assert.equal(out.reason, "signal");
  const h2 = harness();
  const out2 = await runWatch({ runCycle: async () => { const e = new Error("x"); e.name = "InterruptedError"; throw e; }, log: h2.log, intervalMs: 100, heartbeatMs: 100, now: h2.now, sleep: h2.sleep });
  assert.equal(out2.reason, "interrupted");
});

test("default sleep resolves early on abort", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const entries = [];
  const started = Date.now();
  await runWatch({ runCycle: async () => ({ state: { phase: "complete" } }), log: async (s) => entries.push(s), intervalMs: 60_000, heartbeatMs: 60_000, signal: controller.signal });
  assert.ok(Date.now() - started < 5000);
  assert.equal(entries.at(-1), "watch-stopped");
});
