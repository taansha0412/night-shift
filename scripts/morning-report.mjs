// Rebuilds runs/morning-report.html and .md from the logs in runs/.
// Usage: node scripts/morning-report.mjs [runsDir]
import { resolve } from "node:path";
import { writeMorningReport } from "../src/report.mjs";

const runsDir = resolve(process.argv[2] ?? "runs");
const { htmlPath, mdPath, data } = await writeMorningReport(runsDir);
console.log(`Wrote ${htmlPath}\nWrote ${mdPath}\n${data.items.length} issue(s) in the report.`);
