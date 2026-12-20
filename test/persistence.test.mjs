import assert from "node:assert/strict";
import { readFile, rm, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { acquireLock, createRunLogger, loadState, loadStateOrQuarantine, saveState, writeReport } from "../src/persistence.mjs";
import { loadLedger, recordLedger, shouldSkip } from "../src/ledger.mjs";
import { tempRoot } from "./helpers.mjs";

test("state is saved atomically/durably and missing state loads as null", async () => {
  const root = await tempRoot();
  try {
    const path = join(root, "state", "s.json");
    assert.equal(await loadState(path), null);
    await saveState(path, { version: 1, phase: "fetching" });
    assert.deepEqual(await loadState(path), { version: 1, phase: "fetching" });
    assert.deepEqual((await readdir(join(root, "state"))).sort(), ["s.json"]); // no leftover .tmp
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("corrupt state is quarantined instead of blocking future runs", async () => {
  const root = await tempRoot();
  try {
    const path = join(root, "s.json");
    await writeFile(path, "{ not json");
    const { state, quarantinedTo } = await loadStateOrQuarantine(path, () => 123);
    assert.equal(state, null);
    assert.ok(quarantinedTo.endsWith("s.json.corrupt-123"));
    assert.equal(await readFile(quarantinedTo, "utf8"), "{ not json");
    assert.equal((await loadStateOrQuarantine(path)).state, null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("logger appends timestamped JSONL and report is written", async () => {
  const root = await tempRoot();
  try {
    const log = createRunLogger(join(root, "run"), { now: () => new Date("2026-12-19T00:00:00Z"), fileName: "x.jsonl" });
    await log("a", { n: 1 });
    await log("b");
    const lines = (await readFile(join(root, "run", "x.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(lines.map((l) => l.step), ["a", "b"]);
    assert.equal(lines[0].timestamp, "2026-12-19T00:00:00.000Z");
    assert.ok((await writeReport(join(root, "run"), "# hi")).endsWith("handover.md"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("run lock blocks a live holder and recovers a stale one", async () => {
  const root = await tempRoot();
  try {
    const lock = join(root, "l.lock");
    const release = await acquireLock(lock);
    await assert.rejects(acquireLock(lock), /Another run is active/);
    await release();
    await writeFile(lock, JSON.stringify({ pid: 999999 }));
    const again = await acquireLock(lock, { isAlive: () => false });
    await again();
    await writeFile(lock, "garbage");
    await (await acquireLock(lock, { isAlive: () => true })).call();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ledger skips handled issues, retries failures after 24h", async () => {
  const root = await tempRoot();
  try {
    const path = join(root, "ledger.json");
    const ledger = await loadLedger(path);
    assert.deepEqual(ledger.entries, {});
    await recordLedger(path, ledger, "K1", "attempted", "d", "2026-12-19T00:00:00.000Z");
    await recordLedger(path, ledger, "K2", "failed", "d", "2026-12-19T00:00:00.000Z");
    const reloaded = await loadLedger(path);
    const t0 = Date.parse("2026-12-19T01:00:00Z");
    assert.equal(shouldSkip(reloaded.entries.K1, t0), true);
    assert.equal(shouldSkip(reloaded.entries.K2, t0), true);
    assert.equal(shouldSkip(reloaded.entries.K2, t0 + 25 * 3600_000), false);
    assert.equal(shouldSkip(undefined, t0), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
