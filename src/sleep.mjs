import { setTimeout as delay } from "node:timers/promises";

/** Sleep that resolves early (without throwing) when the signal aborts. */
export async function defaultSleep(ms, signal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  }
}
