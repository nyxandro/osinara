/**
 * When a schedule that brings the person nothing is asked whether it is still needed (#638).
 *
 * Exports:
 * - `ScheduleSilence`: the runs in a row after which the person got nothing, and the questions asked about them.
 * - `IdleReview`, `idleReviewDue`: the question a run carries, or null, and whether the person must hear.
 * - `silenceAfterRun`: the count after a run that ended.
 * - `REVIEW_HOURS`: when a question about a schedule may reach the person, by its own clock.
 *
 * Key constructs:
 * - What counts is whether the person got anything, never whether the model wrote text: a voice message sent by a tool is a
 *   result. A failed run neither counts nor clears the count.
 * - Silence proves nothing by itself: «скажи, если сайт упадёт» may be silent for a year and still be wanted. So the server
 *   only counts and asks; the agent decides. The first time it may decide in silence, the second time in the same silence it
 *   has to write to the person, and a server message stands in for one it does not write.
 * - Both a number and a time are needed: by number alone an hourly scenario would be asked within a day, by time alone one
 *   that stood paused. A very frequent one is asked by number, or it would run thousands of times first.
 * - Every question doubles the distance to the next, up to half a year. A message written because of the question is not a
 *   result of the scenario, so it does not start the count anew.
 * - The question may end in a message, and an hourly scenario would send it at three in the morning: it waits for the day,
 *   unless the schedule runs only at night.
 * - A schedule with a check runs without a find only on its own day, once a month or so: two such days in a row are enough.
 */
import { instantToLocal, localParts } from "../scheduling/wall-clock.js";

const DAY = 24 * 60 * 60_000;
const DOUBLINGS_MAX = 5;
const DAYS_MAX = 180;
/** From the first hour up to, not including, the second. */
export const REVIEW_HOURS = { from: 10, until: 20 } as const;

const LIMITS = {
  /** Its silent runs cost a model call each time. */
  everyRunCallsModel: { burst: 200, days: 7, runs: 14 },
  /** Finds that were never worth telling (`burst`), or own days that brought nothing. */
  withCheck: { burst: 10, days: 30, runs: 1 },
} as const;

export interface ScheduleSilence {
  readonly lastReviewAt: Date | null;
  readonly reviews: number;
  readonly runsAtLastReview: number;
  readonly silentRuns: number;
  readonly silentSince: Date | null;
}

export interface IdleReview {
  readonly mustTellPerson: boolean;
  readonly silentRuns: number;
  readonly since: Date;
}

export const NO_SILENCE: ScheduleSilence = { lastReviewAt: null, reviews: 0, runsAtLastReview: 0, silentRuns: 0, silentSince: null };

function isDaytime(now: Date, timezone: string): boolean {
  const { hour } = localParts(instantToLocal(now, timezone));
  return hour >= REVIEW_HOURS.from && hour < REVIEW_HOURS.until;
}

/** `foundByCheck`: on such a run only too many useless finds raise the question; time belongs to the own day. */
export function idleReviewDue(
  silence: ScheduleSilence,
  schedule: { readonly foundByCheck: boolean; readonly hasCheck: boolean; readonly timezone: string },
  now: Date,
): IdleReview | null {
  if (silence.silentSince === null) return null;
  const limits = schedule.hasCheck ? LIMITS.withCheck : LIMITS.everyRunCallsModel;
  const factor = 2 ** Math.min(silence.reviews, DOUBLINGS_MAX);
  const runs = silence.silentRuns - silence.runsAtLastReview;
  const quietDays = (now.getTime() - (silence.lastReviewAt ?? silence.silentSince).getTime()) / DAY;
  const due = (waited: { readonly bursts: number; readonly days: number }) =>
    (!schedule.foundByCheck && runs >= limits.runs && quietDays >= Math.min(limits.days * factor, DAYS_MAX) + waited.days) ||
    runs >= limits.burst * factor * waited.bursts;
  if (!due({ bursts: 1, days: 0 })) return null;
  // At night the question waits: a day longer, or as many runs again, which only a schedule of nights ever reaches. Finds may
  // pile up in one evening, and their question waits for the next find by day or for the own day.
  if (!isDaytime(now, schedule.timezone) && (schedule.foundByCheck || !due({ bursts: 2, days: 1 }))) return null;
  // What the run is told is kept with it: a check set during the run changes what the next question asks, not this one.
  return { mustTellPerson: schedule.hasCheck || silence.reviews > 0, silentRuns: silence.silentRuns, since: silence.silentSince };
}

export function silenceAfterRun(
  silence: ScheduleSilence,
  run: { readonly completedAt: Date; readonly reachedPerson: boolean; readonly reviewed: boolean; readonly scheduledFor: Date },
): ScheduleSilence {
  if (run.reachedPerson && !run.reviewed) return NO_SILENCE;
  const silentRuns = silence.silentRuns + 1;
  return {
    ...silence,
    silentRuns,
    silentSince: silence.silentSince ?? run.scheduledFor,
    ...(run.reviewed ? { lastReviewAt: run.completedAt, reviews: silence.reviews + 1, runsAtLastReview: silentRuns } : {}),
  };
}
