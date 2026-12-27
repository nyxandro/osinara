/**
 * Time as an explicit dependency of the long downloads.
 *
 * Exports:
 * - `Clock`, `Sleep`: what the download waits receive, so tests run hours in milliseconds.
 * - `monotonicClock`, `sleepFor`: the real ones; a fresh server that corrects its date while we wait
 *   must not look like a stalled download, hence not `Date.now`.
 */
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

/** Milliseconds from an arbitrary fixed point; never goes backwards. */
export type Clock = () => number;
/** Rejects as soon as `signal` is aborted; the caller decides what the abort meant. */
export type Sleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;

export const monotonicClock: Clock = () => performance.now();

export const sleepFor: Sleep = async (milliseconds, signal) => {
  await delay(milliseconds, undefined, { signal });
};
