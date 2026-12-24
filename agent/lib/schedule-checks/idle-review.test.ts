/**
 * When a silent schedule is asked whether it is still needed (#638).
 *
 * Constructs covered:
 * - An hourly scenario is asked after a week, a daily one after two, a weekly one after fourteen; one that runs every five
 *   minutes by number, within a day. A silence that ended with a message in time is never asked about.
 * - At night the question waits for the day; a scenario that runs only at night is asked all the same.
 * - The first question may be decided in silence, the second demands a message; each is twice as far as the last, and a
 *   message written because of the question does not start the count anew.
 * - A schedule with a check is asked on its second silent own day, and on a find only after ten useless ones.
 * - Property: a year of silence brings a few questions at most, whatever the rhythm, and the person hears of it.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { idleReviewDue, NO_SILENCE, type ScheduleSilence, silenceAfterRun } from "./idle-review.js";

const START = new Date("2026-11-01T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Runs of one rhythm; `reaches` says whether run `n` brought the person something. Returns the days of the questions. */
function questions(everyHours: number, runs: number, options: { hasCheck?: boolean; reaches?: (n: number) => boolean; timezone?: string } = {}) {
  const asked: { day: number; mustTell: boolean; run: number }[] = [];
  let silence: ScheduleSilence = NO_SILENCE;
  for (let n = 1; n <= runs; n += 1) {
    const at = new Date(START.getTime() + (n - 1) * everyHours * HOUR);
    const review = idleReviewDue(silence, { foundByCheck: false, hasCheck: options.hasCheck ?? false, timezone: options.timezone ?? "UTC" }, at);
    if (review !== null) asked.push({ day: Math.floor((at.getTime() - START.getTime()) / DAY), mustTell: review.mustTellPerson, run: n });
    silence = silenceAfterRun(silence, { completedAt: at, reachedPerson: options.reaches?.(n) ?? false, reviewed: review !== null, scheduledFor: at });
  }
  return asked;
}

describe("the question about a silent schedule", () => {
  it("comes after a week to an hourly scenario, after two to a daily one and after fourteen to a weekly one", () => {
    expect(questions(1, 24 * 8)[0]).toMatchObject({ day: 7, mustTell: false });
    expect(questions(24, 20)[0]).toMatchObject({ day: 14, mustTell: false });
    expect(questions(24 * 7, 20)[0]).toMatchObject({ day: 98 });
  });

  it("comes by number to a scenario that runs every five minutes", () => {
    // Its two hundredth run comes at night, so it is asked at ten in the morning.
    expect(questions(5 / 60, 400)[0]).toMatchObject({ day: 0, run: 22 * 12 + 1 });
  });

  it("waits for the day, unless the scenario runs only at night", () => {
    // Noon in UTC is 22:00 in Brisbane: the hourly one is asked there at ten the next morning.
    expect(questions(1, 24 * 9, { timezone: "Australia/Brisbane" })[0]).toMatchObject({ run: 24 * 7 + 12 + 1 });
    expect(questions(24, 20, { timezone: "Australia/Brisbane" })[0]).toMatchObject({ day: 14 });
    expect(questions(5 / 60, 600, { timezone: "Australia/Brisbane" })[0]).toMatchObject({ run: 201 });
  });

  it("never comes to a scenario that writes now and then", () => {
    // The longest hourly silence that ended with a message on production took about three days.
    expect(questions(1, 24 * 60, { reaches: (n) => n % 72 === 0 })).toEqual([]);
  });

  it("demands a message the second time, and each question is twice as far as the last", () => {
    const asked = questions(1, 24 * 60);

    expect(asked.map(({ day }) => day)).toEqual([7, 21, 49]);
    expect(asked.map(({ mustTell }) => mustTell)).toEqual([false, true, true]);
  });

  it("goes on counting after a message the question itself caused", () => {
    const review = { completedAt: START, reachedPerson: true, reviewed: true, scheduledFor: START };
    const silence = { ...NO_SILENCE, silentRuns: 168, silentSince: START };

    expect(silenceAfterRun(silence, review)).toMatchObject({ reviews: 1, runsAtLastReview: 169, silentRuns: 169, silentSince: START });
    expect(silenceAfterRun(silence, { ...review, reviewed: false })).toEqual(NO_SILENCE);
  });

  it("comes on the second silent own day of a schedule with a check, and by finds only after ten useless ones", () => {
    expect(questions(24 * 30, 4, { hasCheck: true })[0]).toMatchObject({ day: 30, mustTell: true, run: 2 });

    const useless = (silentRuns: number) => idleReviewDue(
      { ...NO_SILENCE, silentRuns, silentSince: START }, { foundByCheck: true, hasCheck: true, timezone: "UTC" }, new Date(START.getTime() + 90 * DAY),
    );
    expect(useless(9)).toBeNull();
    expect(useless(10)).toMatchObject({ silentRuns: 10 });
    // However many come in one evening, their question waits for the day.
    expect(idleReviewDue(
      { ...NO_SILENCE, silentRuns: 60, silentSince: START }, { foundByCheck: true, hasCheck: true, timezone: "UTC" }, new Date("2026-11-20T23:30:00Z"),
    )).toBeNull();
  });

  it("asks a scenario that is silent by design only a few times a year, whatever its rhythm", () => {
    fc.assert(fc.property(fc.integer({ max: 24 * 31, min: 1 }), fc.boolean(), (hours, hasCheck) => {
      // The own day of a schedule with a check comes once a day at most.
      const everyHours = hasCheck ? Math.max(hours, 24) : hours;
      const asked = questions(everyHours, Math.floor((365 * 24) / everyHours), { hasCheck });
      expect(asked.length).toBeLessThanOrEqual(hasCheck ? 9 : 6);
      // The person hears about it within the year, unless it hardly runs at all.
      if (everyHours <= 24 * 7) expect(asked.some(({ mustTell }) => mustTell)).toBe(true);
    }), { numRuns: 40 });
  });
});
