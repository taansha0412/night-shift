import { loadState, saveState } from "./persistence.mjs";

const LEDGER_VERSION = 1;
const RETRY_FAILED_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Cross-night memory: which issues were already handled so a nightly (or watch-mode)
 * rerun does not re-triage with the model or re-submit the same issue to Tirion.
 * outcome: "attempted" (Tirion ran, or was interrupted) | "model-review" | "failed"
 */
export async function loadLedger(path) {
  const ledger = await loadState(path);
  if (ledger && ledger.version === LEDGER_VERSION && ledger.entries) return ledger;
  return { version: LEDGER_VERSION, entries: {} };
}

export async function recordLedger(path, ledger, issueKey, outcome, detail, at) {
  ledger.entries[issueKey] = { outcome, at, detail };
  await saveState(path, ledger);
}

export function shouldSkip(entry, nowMs) {
  if (!entry) return false;
  if (entry.outcome === "failed") {
    const at = Date.parse(entry.at);
    return Number.isFinite(at) && nowMs - at < RETRY_FAILED_AFTER_MS;
  }
  return true;
}
