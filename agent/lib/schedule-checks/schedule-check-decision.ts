/**
 * What one look of a schedule's check leads to: go on in silence, or wake the agent (#638).
 *
 * Exports:
 * - `ScheduleCheckState`, `ScheduleCheckTrouble`: what the check remembers between looks.
 * - `decideScheduleCheck`: the next state, the next look, and why to wake the agent, if at all.
 * - `retryDelayMinutes`: how long a check waits after a run it started came to nothing.
 *
 * Key constructs:
 * - A look that did not happen is never "nothing new": it leaves the position and the count of quiet looks alone.
 * - The agent hears about one trouble once, whatever its kind turns into; only a look that worked ends it. Counting anew
 *   after each notice would wake the agent every quarter of an hour for as long as a service is down.
 * - Lost access is told at once: only the person can bring it back. A service that does not answer is waited out for a day.
 */
import type { JsonObject } from "../../runtime/json.js";

import type { ScheduleCheckResult, ScheduleCheckTrigger } from "./schedule-check-contract.js";

const MINUTE = 60_000;
/** One failure may be the network; three in a row are the script. */
const BROKEN_LOOKS_BEFORE_WAKE = 3;
const UNAVAILABLE_HOURS_BEFORE_WAKE = 24;
/** While nothing can be seen, looking more often than this helps nobody. */
const TROUBLE_INTERVAL_MINUTES = 60;
const RETRY_MAX_MINUTES = 60;
const BACKOFF_MAX_DOUBLINGS = 6;

export interface ScheduleCheckTrouble {
  readonly count: number;
  readonly errorCode: string;
  readonly kind: "access_lost" | "broken" | "unavailable";
  readonly since: Date;
  /** The agent was woken about it already. */
  readonly told: boolean;
}

export interface ScheduleCheckState {
  readonly everyMinutes: number;
  readonly position: JsonObject | null;
  /** Looks in a row that worked and found nothing. */
  readonly quietChecks: number;
  readonly trouble: ScheduleCheckTrouble | null;
}

export interface ScheduleCheckWake {
  readonly output: string | null;
  /** What becomes the check's position once the run has ended; null leaves it as it is. */
  readonly position: JsonObject | null;
  readonly trigger: ScheduleCheckTrigger;
}

export interface ScheduleCheckDecision {
  readonly nextCheckAt: Date;
  readonly state: Omit<ScheduleCheckState, "everyMinutes">;
  readonly wake: ScheduleCheckWake | null;
}

function doubled(minutes: number, times: number, limit: number): number {
  return Math.max(minutes, Math.min(minutes * 2 ** Math.min(times, BACKOFF_MAX_DOUBLINGS), limit));
}

export function retryDelayMinutes(everyMinutes: number, retries: number): number {
  return doubled(everyMinutes, retries, RETRY_MAX_MINUTES);
}

type FailedLook = Exclude<ScheduleCheckResult, { readonly kind: "found" | "quiet" }>;

function troubleAfter(previous: ScheduleCheckTrouble | null, look: FailedLook, now: Date): ScheduleCheckTrouble {
  const same = previous?.kind === look.kind;
  return {
    count: same ? previous.count + 1 : 1,
    errorCode: look.errorCode,
    kind: look.kind,
    since: same ? previous.since : now,
    told: previous?.told ?? false,
  };
}

function isDue(trouble: ScheduleCheckTrouble, now: Date): boolean {
  switch (trouble.kind) {
    case "access_lost": return true;
    case "broken": return trouble.count >= BROKEN_LOOKS_BEFORE_WAKE;
    case "unavailable": return now.getTime() - trouble.since.getTime() >= UNAVAILABLE_HOURS_BEFORE_WAKE * 60 * MINUTE;
  }
}

const TROUBLE_TRIGGERS = { access_lost: "access_lost", broken: "failed", unavailable: "unavailable" } as const;

export function decideScheduleCheck(state: ScheduleCheckState, look: ScheduleCheckResult, now: Date): ScheduleCheckDecision {
  const after = (minutes: number) => new Date(now.getTime() + minutes * MINUTE);
  if (look.kind === "quiet") {
    return {
      nextCheckAt: after(state.everyMinutes),
      state: { position: look.position, quietChecks: state.quietChecks + 1, trouble: null },
      wake: null,
    };
  }
  if (look.kind === "found") {
    return {
      nextCheckAt: after(state.everyMinutes),
      state: { position: state.position, quietChecks: state.quietChecks, trouble: null },
      wake: { output: look.output, position: look.position, trigger: "fired" },
    };
  }
  const trouble = troubleAfter(state.trouble, look, now);
  const wakes = !trouble.told && isDue(trouble, now);
  return {
    nextCheckAt: after(look.kind === "broken"
      ? state.everyMinutes
      : look.kind === "access_lost"
        ? Math.max(state.everyMinutes, TROUBLE_INTERVAL_MINUTES)
        : doubled(state.everyMinutes, trouble.count - 1, TROUBLE_INTERVAL_MINUTES)),
    state: { position: state.position, quietChecks: state.quietChecks, trouble: { ...trouble, told: trouble.told || wakes } },
    wake: wakes
      ? { output: look.kind === "broken" ? look.detail : null, position: null, trigger: TROUBLE_TRIGGERS[look.kind] }
      : null,
  };
}
