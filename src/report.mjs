import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ATTENTION = ["ready-to-merge", "failed", "human-review"];
const LABEL = {
  merged: "Merged", "ready-to-merge": "Ready to merge", failed: "Failed the gate", "human-review": "Needs a look",
  "no-change": "No change made", "pr-open": "Waiting on SonarQube", "fix-ready": "Local fix (unchecked)"
};
const MARKER_LABEL = { pr: "PR opened", ready: "Gate passed", failed: "Gate failed", restart: "Restart survived" };

async function readEntries(dir) {
  let text;
  try { text = await readFile(join(dir, "steps.jsonl"), "utf8"); } catch { return []; }
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      const time = Date.parse(entry.timestamp);
      if (Number.isFinite(time)) entries.push({ ...entry, time });
    } catch { /* ignore a torn last line after a hard kill */ }
  }
  return entries;
}

/** Everything in the report is derived from runs/*\/steps.jsonl, i.e. from what really happened. */
export async function collectNight(runsDir) {
  let dirents = [];
  try { dirents = await readdir(runsDir, { withFileTypes: true }); } catch { /* no runs yet */ }
  const perDir = [];
  for (const dirent of dirents.filter((d) => d.isDirectory())) perDir.push({ name: dirent.name, entries: await readEntries(join(runsDir, dirent.name)) });
  const all = perDir.flatMap((d) => d.entries).sort((a, b) => a.time - b.time);
  const count = (step) => all.filter((e) => e.step === step).length;

  let largestGapMs = 0;
  for (let i = 1; i < all.length; i += 1) largestGapMs = Math.max(largestGapMs, all[i].time - all[i - 1].time);

  const summaries = perDir
    .flatMap((d) => d.entries.filter((e) => e.step === "run-summary").map((summary) => {
      // per-issue time = that issue's last logged event in the same run, so rows show when work really happened
      const lastEvent = new Map();
      for (const e of d.entries) if (e.issueKey && e.time <= summary.time) lastEvent.set(e.issueKey, e.time);
      return { summary, lastEvent };
    }))
    .sort((a, b) => a.summary.time - b.summary.time);
  const items = new Map();
  const earlier = new Set();
  let projectKey;
  let mainGate;
  let summaryText;
  for (const { summary: entry, lastEvent } of summaries) {
    projectKey = entry.projectKey ?? projectKey;
    mainGate = entry.qualityGate ?? mainGate;
    summaryText = entry.summary ?? summaryText;
    for (const result of entry.results ?? []) {
      if (result.status === "already-handled") { earlier.add(result.issueKey); continue; }
      items.set(result.issueKey, { ...result, at: lastEvent.get(result.issueKey) ?? entry.time });
    }
  }
  const alreadyHandledEarlier = [...earlier].filter((key) => !items.has(key)).length;
  const list = [...items.values()].sort((a, b) => a.at - b.at);
  const counts = list.reduce((total, item) => ({ ...total, [item.status]: (total[item.status] ?? 0) + 1 }), {});

  const markers = [];
  let starts = 0;
  for (const e of all) {
    if (e.step === "watch-started") { starts += 1; if (starts > 1) markers.push({ time: e.time, kind: "restart" }); }
    else if (e.step === "run-resumed") markers.push({ time: e.time, kind: "restart" });
    else if (e.step === "tirion-progress" && e.pr) markers.push({ time: e.time, kind: "pr" });
    else if (e.step === "pr-gate-resolved") markers.push({ time: e.time, kind: e.status === "ready-to-merge" || e.status === "merged" ? "ready" : "failed" });
  }

  const runDirs = perDir.filter((d) => d.entries.some((e) => e.step === "run-started"));
  const incompleteRuns = runDirs.filter((d) => !d.entries.some((e) => e.step === "run-summary")).length;
  return {
    projectKey, mainGate, summaryText, items: list, counts, alreadyHandledEarlier, markers, incompleteRuns,
    from: all[0]?.time, to: all.at(-1)?.time, spanMs: all.length ? all.at(-1).time - all[0].time : 0,
    runs: runDirs.length, resumes: count("run-resumed"), processStarts: count("watch-started"),
    heartbeats: count("heartbeat"), tirionRuns: count("tirion-submission-started"), largestGapMs
  };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function headline(data) {
  const c = data.counts;
  const parts = [];
  if (c["ready-to-merge"]) parts.push(`${plural(c["ready-to-merge"], "change")} ${c["ready-to-merge"] === 1 ? "is" : "are"} ready for you to merge`);
  if (c.merged) parts.push(`${plural(c.merged, "change")} merged after the gate passed`);
  if (c.failed) parts.push(`${plural(c.failed, "change")} failed`);
  if (c["human-review"]) parts.push(`${plural(c["human-review"], "issue")} ${c["human-review"] === 1 ? "needs" : "need"} a human look`);
  if (!parts.length) return data.items.length ? "Nothing needs you this morning." : "No eligible issues came up overnight.";
  const [first, ...rest] = parts;
  return `${first[0].toUpperCase()}${first.slice(1)}${rest.length ? `; ${rest.join("; ")}` : ""}.`;
}

export function formatDuration(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const safeUrl = (url) => (/^https?:\/\//i.test(String(url ?? "")) ? url : null);
const when = (time, tz) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(time);
const clock = (time, tz) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(time);

function facts(data) {
  return [
    ["Unattended", data.from ? formatDuration(data.spanMs) : "—"],
    ["Runs", String(data.runs)],
    ["Tirion jobs", String(data.tirionRuns)],
    ["Restarts survived", String(data.resumes + Math.max(0, data.processStarts - 1))],
    ["Longest silence", formatDuration(data.largestGapMs)],
    ["Main gate", data.mainGate ?? "—"]
  ];
}

function timeline(data, tz) {
  if (!data.from || data.spanMs <= 0 || !data.markers.length) return "";
  const width = 720;
  const x = (t) => 12 + ((t - data.from) / data.spanMs) * (width - 24);
  const marks = data.markers.map((m) => {
    const cx = x(m.time).toFixed(1);
    if (m.kind === "restart") return `<line class="m-restart" x1="${cx}" x2="${cx}" y1="8" y2="42"><title>${MARKER_LABEL.restart}, ${esc(when(m.time, tz))}</title></line>`;
    const r = m.kind === "pr" ? 4 : 4.5;
    return `<circle class="m-${m.kind}" cx="${cx}" cy="25" r="${r}"><title>${MARKER_LABEL[m.kind]}, ${esc(when(m.time, tz))}</title></circle>`;
  }).join("");
  const used = [...new Set(data.markers.map((m) => m.kind))];
  return `<section><h2>The night</h2>
<svg viewBox="0 0 ${width} 50" role="img" aria-label="Timeline of the night"><line class="axis" x1="12" x2="${width - 12}" y1="25" y2="25"/>${marks}</svg>
<div class="axis-labels"><span>${esc(clock(data.from, tz))}</span><span>${esc(clock(data.to, tz))}</span></div>
<p class="legend">${used.map((k) => `<span class="k k-${k}"></span>${MARKER_LABEL[k]}`).join("") }</p></section>`;
}

function itemRow(item, tz) {
  const url = safeUrl(item.pr?.url);
  const pr = item.pr ? (url ? `<a href="${esc(url)}">PR #${esc(item.pr.number)}</a>` : `PR #${esc(item.pr.number)}`) : "";
  return `<li class="s-${esc(item.status)}"><div class="row"><span class="status">${esc(LABEL[item.status] ?? item.status)}</span><code>${esc(item.file ?? item.rule ?? item.issueKey)}</code>${pr ? `<span class="pr">${pr}</span>` : ""}</div><p>${esc(item.reason)}</p></li>`;
}

export function renderHtml(data, { timeZone, generatedAt = new Date() } = {}) {
  const attention = data.items.filter((i) => ATTENTION.includes(i.status));
  const range = data.from ? `${esc(when(data.from, timeZone))} → ${esc(when(data.to, timeZone))}` : "No runs recorded yet";
  const rows = data.items.map((i) => `<tr><td class="t">${esc(clock(i.at, timeZone))}</td><td><code>${esc(i.file ?? i.issueKey)}</code><span class="rule">${esc(i.rule ?? "")}</span></td><td class="s-${esc(i.status)}">${esc(LABEL[i.status] ?? i.status)}</td><td>${i.pr && safeUrl(i.pr.url) ? `<a href="${esc(i.pr.url)}">#${esc(i.pr.number)}</a>` : ""}</td></tr>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Morning report${data.projectKey ? ` · ${esc(data.projectKey)}` : ""}</title>
<style>
:root{--bg:#f5f2ea;--ink:#1f1d1a;--muted:#6b665c;--rule:#d9d3c4;--ok:#3d6a4b;--warn:#a8741a;--bad:#a8432a;--link:#7a3b1e;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#1c1a17;--ink:#ece7da;--muted:#a09a8c;--rule:#38342d;--ok:#7fb48e;--warn:#d6a24a;--bad:#e0876c;--link:#e0a07a;color-scheme:dark}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:760px;margin:0 auto;padding:56px 24px 72px}
.kicker{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:0 0 8px}
h1{font:600 38px/1.15 Georgia,"Iowan Old Style","Palatino Linotype",serif;margin:0 0 6px;letter-spacing:-.01em}
.when{color:var(--muted);margin:0 0 28px}
.headline{font:400 22px/1.45 Georgia,"Iowan Old Style",serif;margin:0 0 36px;padding-left:16px;border-left:3px solid var(--link)}
dl.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:0;margin:0 0 44px;border-top:1px solid var(--rule)}
dl.facts div{padding:14px 12px 14px 0;border-bottom:1px solid var(--rule)}
dt{font-size:12px;letter-spacing:.05em;text-transform:uppercase;color:var(--muted)}
dd{margin:2px 0 0;font:600 22px/1.2 Georgia,serif;font-variant-numeric:tabular-nums}
h2{font:600 13px/1 system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:0 0 14px}
section{margin:0 0 44px}
ul.need{list-style:none;margin:0;padding:0}
ul.need li{padding:14px 0;border-top:1px solid var(--rule)}
ul.need li:last-child{border-bottom:1px solid var(--rule)}
.row{display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}
.status{font-weight:600;font-size:14px}
.s-ready-to-merge .status,td.s-ready-to-merge,td.s-merged{color:var(--ok)}
.s-failed .status,td.s-failed{color:var(--bad)}
.s-human-review .status,td.s-human-review{color:var(--warn)}
ul.need p{margin:4px 0 0;color:var(--muted);font-size:15px}
.pr{margin-left:auto;font-size:14px}
code{font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
a{color:var(--link);text-underline-offset:3px}
svg{width:100%;height:auto;display:block}
.axis{stroke:var(--rule);stroke-width:2}
.m-restart{stroke:var(--ink);stroke-width:1.5;stroke-dasharray:3 3}
.m-pr{fill:var(--bg);stroke:var(--link);stroke-width:2}
.m-ready{fill:var(--ok)}.m-failed{fill:var(--bad)}
.axis-labels{display:flex;justify-content:space-between;font-size:13px;color:var(--muted)}
.legend{font-size:13px;color:var(--muted);margin:10px 0 0}
.k{display:inline-block;width:9px;height:9px;border-radius:50%;margin:0 6px 0 14px;vertical-align:baseline}
.k:first-child{margin-left:0}
.k-pr{border:2px solid var(--link)}.k-ready{background:var(--ok)}.k-failed{background:var(--bad)}.k-restart{width:0;height:12px;border-radius:0;border-left:2px dashed var(--ink);margin-right:8px}
table{width:100%;border-collapse:collapse;font-size:15px}
th{font:600 12px/1 system-ui,sans-serif;letter-spacing:.05em;text-transform:uppercase;color:var(--muted);text-align:left;padding:0 8px 10px 0}
td{padding:10px 8px 10px 0;border-top:1px solid var(--rule);vertical-align:top}
td.t{color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.rule{display:block;font-size:12px;color:var(--muted)}
blockquote{margin:0;padding:0 0 0 16px;border-left:1px solid var(--rule);color:var(--ink)}
.note{color:var(--muted);font-size:14px}
footer{color:var(--muted);font-size:13px;border-top:1px solid var(--rule);padding-top:16px}
@media (max-width:520px){h1{font-size:30px}.headline{font-size:19px}th:nth-child(4),td:nth-child(4){display:none}}
</style></head>
<body><main>
<p class="kicker">tech-debt-night-crew${data.projectKey ? ` · ${esc(data.projectKey)}` : ""}</p>
<h1>Morning report</h1>
<p class="when">${range}</p>
<p class="headline">${esc(headline(data))}</p>
<dl class="facts">${facts(data).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
${attention.length ? `<section><h2>Needs you</h2><ul class="need">${attention.map((i) => itemRow(i, timeZone)).join("")}</ul></section>` : ""}
${timeline(data, timeZone)}
${data.items.length ? `<section><h2>Everything handled (${data.items.length})</h2><table><thead><tr><th>Time</th><th>Issue</th><th>Result</th><th>PR</th></tr></thead><tbody>${rows}</tbody></table>${data.alreadyHandledEarlier ? `<p class="note">${plural(data.alreadyHandledEarlier, "more issue")} skipped because an earlier run already handled ${data.alreadyHandledEarlier === 1 ? "it" : "them"}.</p>` : ""}</section>` : ""}
${data.summaryText ? `<section><h2>Handover agent's note</h2><blockquote>${esc(data.summaryText).replace(/\n+/g, "<br>")}</blockquote></section>` : ""}
${data.incompleteRuns ? `<p class="note">${plural(data.incompleteRuns, "run")} ${data.incompleteRuns === 1 ? "has" : "have"} no summary yet: still in progress, or stopped before finishing.</p>` : ""}
<footer>Built from the run logs in <code>runs/</code>, nothing else. Merging stays with you: a change is only marked ready after SonarQube's pull-request gate passed. Generated ${esc(when(generatedAt, timeZone))}.</footer>
</main></body></html>
`;
}

export function renderMarkdown(data, { timeZone, generatedAt = new Date() } = {}) {
  const lines = [`# Morning report${data.projectKey ? ` — ${data.projectKey}` : ""}`, ""];
  if (data.from) lines.push(`${when(data.from, timeZone)} → ${when(data.to, timeZone)}`, "");
  lines.push(`**${headline(data)}**`, "", ...facts(data).map(([k, v]) => `- ${k}: ${v}`), "");
  const attention = data.items.filter((i) => ATTENTION.includes(i.status));
  if (attention.length) {
    lines.push("## Needs you", "");
    for (const i of attention) lines.push(`- **${LABEL[i.status]}** \`${i.file ?? i.rule ?? i.issueKey}\`${i.pr ? ` — [PR #${i.pr.number}](${safeUrl(i.pr.url) ?? "#"})` : ""}: ${String(i.reason).replace(/\s+/g, " ")}`);
    lines.push("");
  }
  if (data.items.length) {
    lines.push(`## Everything handled (${data.items.length})`, "", "| Time | Issue | Result | PR |", "| --- | --- | --- | --- |");
    for (const i of data.items) lines.push(`| ${clock(i.at, timeZone)} | \`${i.file ?? i.issueKey}\` ${i.rule ? `(${i.rule})` : ""} | ${LABEL[i.status] ?? i.status} | ${i.pr ? `[#${i.pr.number}](${safeUrl(i.pr.url) ?? "#"})` : ""} |`);
    lines.push("");
  }
  if (data.summaryText) lines.push("## Handover agent's note", "", ...data.summaryText.split("\n").map((l) => `> ${l}`), "");
  lines.push(`_Built from the logs in runs/. Generated ${when(generatedAt, timeZone)}._`, "");
  return lines.join("\n");
}

export async function writeMorningReport(runsDir, options = {}) {
  const data = await collectNight(runsDir);
  await mkdir(runsDir, { recursive: true });
  const htmlPath = join(runsDir, "morning-report.html");
  const mdPath = join(runsDir, "morning-report.md");
  await writeFile(htmlPath, renderHtml(data, options), "utf8");
  await writeFile(mdPath, renderMarkdown(data, options), "utf8");
  return { htmlPath, mdPath, data };
}
