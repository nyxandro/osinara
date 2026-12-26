/**
 * What the server may check for a schedule without the model, and what one check can mean (#638).
 *
 * Exports:
 * - `ScheduleCheckKind`, `ScheduleCheckSpec`: a Bash script or a mail search, and how often to look; `FirstLookedCheck`:
 *   the same once it was tried.
 * - Limits of a check: length, run time, interval, the text the agent gets, how far the schedule's own day may be.
 * - `ScheduleCheckResult`: what one look brought.
 * - `ScheduleCheckTrigger`: why a check woke the agent.
 * - `LETTERS_BY_SENDERS`: whose text a look at the mail brings.
 *
 * A check stands beside its schedule and never replaces it: the schedule's own day still comes, and the agent then looks
 * itself. That day may be a month away at most, so a watch nobody remembers is reviewed instead of running forever.
 */
import type { JsonObject } from "../../runtime/json.js";
import { localMoment } from "../chat-clock/local-moment.js";
import type { ForeignText } from "../foreign-text.js";

export const SCHEDULE_CHECK_KINDS = ["mail", "script"] as const;
export type ScheduleCheckKind = (typeof SCHEDULE_CHECK_KINDS)[number];

export interface ScheduleCheckSpec {
  /** A mail search, or the text of a Bash script. */
  readonly condition: string;
  readonly everyMinutes: number;
  readonly kind: ScheduleCheckKind;
}

export const SCHEDULE_CHECK_SCRIPT_MAX_LENGTH = 4_000;
export const SCHEDULE_CHECK_QUERY_MAX_LENGTH = 500;
export const SCHEDULE_CHECK_SCRIPT_TIMEOUT_SECONDS = 60;
export const SCHEDULE_CHECK_MAIL_TIMEOUT_MILLISECONDS = 45_000;
// A script keeps the chat's sandbox container awake, and nobody waits for a letter by the second.
export const SCHEDULE_CHECK_MIN_INTERVAL_MINUTES = 5;
export const SCHEDULE_CHECK_MAX_INTERVAL_MINUTES = 1_440;
/** The database holds no more; a longer report belongs in a file the check writes. */
export const SCHEDULE_CHECK_OUTPUT_MAX_LENGTH = 4_000;
export const SCHEDULE_CHECK_OWN_DAY_MAX_DAYS = 31;
/** The schedule's own day waits this long for the look that goes before it, then comes without one. */
export const SCHEDULE_CHECK_OWN_DAY_WAIT_MINUTES = 10;

/** A check as it is saved: a first look has shown that it works, and what is there already is not news. */
export interface FirstLookedCheck {
  readonly firstLook: { readonly at: Date; readonly position: JsonObject | null };
  readonly spec: ScheduleCheckSpec;
}

export type ScheduleCheckResult =
  /** Nothing new. The position still moves: letters seen long ago leave it. */
  | { readonly kind: "quiet"; readonly position: JsonObject | null }
  /** `position` counts as seen only once the run it starts has ended. */
  | { readonly kind: "found"; readonly output: string; readonly position: JsonObject }
  /** The script itself failed. */
  | { readonly detail: string; readonly errorCode: string; readonly kind: "broken" }
  /** The account is disconnected, its grant is withdrawn, or the owner turned the tool off. */
  | { readonly errorCode: string; readonly kind: "access_lost" }
  /** Nobody looked: the sandbox or the service did not answer. Never the same as "nothing new". */
  | { readonly errorCode: string; readonly kind: "unavailable" };

/** Whose text a look at the mail brings, put before it for the model. */
export const LETTERS_BY_SENDERS: ForeignText = {
  correspondence: true, origin: "The senders wrote the names and subjects below, not your person and not the application",
};

/** A letter is listed before anybody's clock is known, in UTC; the model reads when it came on the clock it is told. */
export function lettersOnClock(letters: string, timezone: string): string {
  return letters.replace(/(?<=, received )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z(?=, from )/gu, (at) => localMoment(new Date(at), timezone));
}

/** `failed`: a script broke several times in a row. */
export type ScheduleCheckTrigger = "access_lost" | "failed" | "fired" | "unavailable";
