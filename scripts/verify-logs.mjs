// Reads every runs/*/steps.jsonl and reports the real observed time span, so you can
// check the "6 hours unattended" rule against the logs you actually produced.
// Usage: node scripts/verify-logs.mjs [runsDir] [--min-hours 6]
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const minIndex = args.indexOf("--min-hours");
const minHours = minIndex >= 0 ? Number(args[minIndex + 1]) : 6;
const runsDir = resolve(args.find((arg, i) => !arg.startsWith("--") && i !== minIndex + 1) ?? "runs");

const entries = [];
let malformed = 0;
for (const dir of await readdir(runsDir, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  let text;
  try { text = await readFile(join(runsDir, dir.name, "steps.jsonl"), "utf8"); } catch { continue; }
  for (const line of text.split("\n").filter(Boolean)) {
    try {
      const entry = JSON.parse(line);
      const time = Date.parse(entry.timestamp);
      if (Number.isFinite(time)) entries.push({ time, step: entry.step, dir: dir.name });
      else malformed += 1;
    } catch { malformed += 1; }
  }
}
if (!entries.length) { console.error(`No log entries found in ${runsDir}`); process.exit(1); }
entries.sort((a, b) => a.time - b.time);
let maxGap = 0;
for (let i = 1; i < entries.length; i += 1) maxGap = Math.max(maxGap, entries[i].time - entries[i - 1].time);
const count = (step) => entries.filter((entry) => entry.step === step).length;
const spanHours = (entries.at(-1).time - entries[0].time) / 3_600_000;
console.log(`First entry : ${new Date(entries[0].time).toISOString()}`);
console.log(`Last entry  : ${new Date(entries.at(-1).time).toISOString()}`);
console.log(`Span        : ${spanHours.toFixed(2)} h across ${new Set(entries.map((e) => e.dir)).size} log dirs, ${entries.length} entries (${malformed} malformed)`);
console.log(`Largest gap : ${(maxGap / 60_000).toFixed(1)} min between consecutive entries`);
console.log(`Events      : watch-started=${count("watch-started")} cycles=${count("cycle-started")} heartbeats=${count("heartbeat")} resumes=${count("run-resumed")} tirion-runs=${count("tirion-submission-started")}`);
if (spanHours < minHours) { console.error(`FAIL: span is below ${minHours} h`); process.exit(2); }
console.log(`OK: span >= ${minHours} h`);
