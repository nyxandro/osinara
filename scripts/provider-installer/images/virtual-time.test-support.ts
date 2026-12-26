/**
 * Virtual time and recorders shared by the download tests.
 *
 * Exports:
 * - `createVirtualTime`: `clock` and `sleep` that jump to the next sleeper instead of waiting.
 * - `createRecorders`: a step and an install log that remember what they were given.
 */
import type { InstallLog, StepHandle } from "../contracts.js";
import type { Clock, Sleep } from "./timing.js";

interface Sleeper {
  readonly at: number;
  readonly wake: () => void;
}

export interface VirtualTime {
  readonly clock: Clock;
  /** Settles like `work`, moving the clock whenever everything in it is asleep. */
  readonly run: <T>(work: Promise<T>) => Promise<T>;
  readonly sleep: Sleep;
}

export function createVirtualTime(): VirtualTime {
  const sleepers = new Set<Sleeper>();
  let now = 0;
  return {
    clock: () => now,
    run: async (work) => {
      let settled = false;
      const finish = (): void => { settled = true; };
      work.then(finish, finish);
      for (;;) {
        await new Promise((resolve) => setImmediate(resolve));
        if (settled) return await work;
        const [next] = [...sleepers].sort((left, right) => left.at - right.at);
        if (!next) throw new Error("The work neither finished nor sleeps");
        sleepers.delete(next);
        now = next.at;
        next.wake();
      }
    },
    sleep: (milliseconds, signal) => new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("sleep aborted"));
        return;
      }
      const cancel = (): void => {
        sleepers.delete(sleeper);
        reject(new Error("sleep aborted"));
      };
      const sleeper: Sleeper = {
        at: now + milliseconds,
        wake: () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        },
      };
      sleepers.add(sleeper);
      signal?.addEventListener("abort", cancel, { once: true });
    }),
  };
}

export interface Recorders {
  readonly details: string[];
  readonly events: { readonly details: Readonly<Record<string, unknown>>; readonly event: string }[];
  readonly log: InstallLog;
  readonly step: StepHandle;
}

export function createRecorders(): Recorders {
  const details: string[] = [];
  const events: Recorders["events"] = [];
  return {
    details,
    events,
    log: {
      path: "/tmp/osinara-install.log",
      redact: () => undefined,
      write: (event, eventDetails = {}) => { events.push({ details: eventDetails, event }); },
    },
    step: { update: (detail) => { details.push(detail); } },
  };
}
