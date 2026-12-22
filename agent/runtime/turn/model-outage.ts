/**
 * Waiting out a model that does not answer at all.
 *
 * Exports:
 * - `ModelOutagePatience`: how long one turn waits, with what pauses, and what may end the wait early.
 * - `createModelOutageWait`: the wait of one model call, the summary call of a compaction included.
 * - `mayStillWait`: whether nothing has ended the turn's patience meanwhile.
 * - `ModelCallTiming`, `REAL_TIMING`, `pauseOrCancel`: the clock and the pauses of a model call's recovery.
 *
 * Key constructs:
 * - The model hub's short outages ran 30 s to 2 min and outlasted AI SDK's own retries (~6 s), failing whole turns
 *   (#417). A call has no side effect, tools run after it, so it can wait the outage out and the turn goes on from
 *   the same step.
 * - How long is the application's choice for each turn: a chat waits behind one, nobody waits for a run by schedule.
 * - The wait ends at a moment, not after a number of attempts: a refusal that itself takes a minute must not stretch it.
 */
import { setTimeout as delay } from "node:timers/promises";

import { TurnCancelledError } from "./model-errors.js";

export interface ModelOutagePatience {
  /** Asked at least every fifteen seconds of a pause and before a quick repeat; `false` ends the wait and the call fails. */
  readonly mayWait?: () => Promise<boolean>;
  /**
   * Whether a model that takes requests but hangs or breaks off is waited for too, once the quick repeats of such a
   * call run out. Otherwise the turn fails then.
   */
  readonly outlastsBrokenAnswers: boolean;
  /** The pauses in order; the last one repeats. */
  readonly pausesMs: readonly number[];
  /** Told that a wait began, and that the model answered after it. */
  readonly report?: (event: { readonly kind: "started" } | { readonly kind: "recovered"; readonly waitedMs: number }) => void;
  /** The moment the wait of an outage that began at `startedAt` is over: no pause starts that would end later. */
  readonly until: (startedAt: number) => number;
}

export interface ModelCallTiming {
  readonly now: () => number;
  readonly random: () => number;
  /** Rejects early once `signal` aborts. */
  readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

export const REAL_TIMING: ModelCallTiming = {
  now: Date.now,
  random: Math.random,
  sleep: (milliseconds, signal) => delay(milliseconds, undefined, { signal }),
};

const MAY_WAIT_CHECK_INTERVAL_MS = 15_000;

export async function pauseOrCancel(timing: ModelCallTiming, milliseconds: number, signal: AbortSignal): Promise<void> {
  try {
    await timing.sleep(milliseconds, signal);
  } catch (error) {
    if (signal.aborted) throw new TurnCancelledError({ cause: signal.reason });
    throw error;
  }
}

export async function mayStillWait(patience: ModelOutagePatience): Promise<boolean> {
  return patience.mayWait === undefined || await patience.mayWait();
}

/** Whether the whole pause went by; `false` once the wait was ended in the middle of it. */
async function pauseWhileAllowed(
  timing: ModelCallTiming, milliseconds: number, signal: AbortSignal, patience: ModelOutagePatience,
): Promise<boolean> {
  const slice = patience.mayWait === undefined ? milliseconds : MAY_WAIT_CHECK_INTERVAL_MS;
  for (let left = milliseconds; left > 0; left -= slice) {
    if (!await mayStillWait(patience)) return false;
    await pauseOrCancel(timing, Math.min(left, slice), signal);
  }
  return true;
}

export interface ModelOutageWait {
  /** The model answered: the outage, if there was one, is over. */
  answered(): void;
  /** Waits before the next try; `false` when the turn's patience is over. A cancellation ends it with `TurnCancelledError`. */
  pause(): Promise<boolean>;
}

/** The outage wait of one model call; the caller decides which failures are an outage. */
export function createModelOutageWait(signal: AbortSignal, patience: ModelOutagePatience, timing: ModelCallTiming = REAL_TIMING): ModelOutageWait {
  let startedAt: number | undefined;
  let pauses = 0;
  return {
    answered() {
      if (startedAt !== undefined && pauses > 0) patience.report?.({ kind: "recovered", waitedMs: timing.now() - startedAt });
    },
    async pause() {
      startedAt ??= timing.now();
      const pause = patience.pausesMs[Math.min(pauses, patience.pausesMs.length - 1)]!;
      if (timing.now() + pause > patience.until(startedAt)) return false;
      if (pauses === 0) patience.report?.({ kind: "started" });
      pauses += 1;
      return await pauseWhileAllowed(timing, pause, signal, patience);
    },
  };
}
