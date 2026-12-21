import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
export async function defaultSleep(ms, signal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  }
}
