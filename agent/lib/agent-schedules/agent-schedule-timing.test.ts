/**
 * When a schedule runs next and in what rhythm, as the agent reads it (#623).
 *
 * Constructs covered:
 * - The rhythm is said in the schedule's own clock for every kind of recurrence; a one-time schedule has none.
 * - A running wake-up that set its next check shows that time, not the time of the run that is going.
 * - A running schedule that set no time names no next one: only its rhythm says when it comes.
 */
import { describe, expect, it } from "vitest";

import { describeScheduleRhythm, scheduleTiming } from "./agent-schedule-timing.js";

const MOSCOW = "Europe/Moscow";
const ANCHOR = "2026-12-21 18:30";

describe("describeScheduleRhythm", () => {
  it.each([
    [{ interval: 1, kind: "daily" }, "every day at 18:30 Europe/Moscow"],
    [{ interval: 3, kind: "daily" }, "every 3 days at 18:30 Europe/Moscow, counted from 2026-12-21"],
    [{ interval: 1, kind: "minutely" }, "every minute"],
    [{ interval: 30, kind: "minutely" }, "every 30 minutes, counted from 2026-12-21 18:30 Europe/Moscow"],
    [{ interval: 6, kind: "hourly" }, "every 6 hours, counted from 2026-12-21 18:30 Europe/Moscow"],
    [{ daysOfWeek: [5, 1], interval: 1, kind: "weekly" }, "every week on Monday, Friday at 18:30 Europe/Moscow"],
    [{ daysOfWeek: [2], interval: 2, kind: "weekly" }, "every 2 weeks on Tuesday at 18:30 Europe/Moscow, counted from 2026-12-21"],
    [{ interval: 1, kind: "monthly" }, "every month on day 21 at 18:30 Europe/Moscow"],
    [{ interval: 1, kind: "yearly" }, "every year on 12-21 at 18:30 Europe/Moscow"],
  ] as const)("says %j", (recurrence, expected) => {
    const mutable = "daysOfWeek" in recurrence ? { ...recurrence, daysOfWeek: [...recurrence.daysOfWeek] } : recurrence;
    expect(describeScheduleRhythm(mutable, ANCHOR, MOSCOW)).toBe(expected);
  });

  it.each([
    [{ interval: 1, kind: "monthly" }, "2026-01-31 09:00", "every month on day 31 (the last day of a shorter month) at 09:00 Europe/Moscow"],
    [{ interval: 1, kind: "monthly" }, "2026-01-28 09:00", "every month on day 28 at 09:00 Europe/Moscow"],
    [{ interval: 1, kind: "yearly" }, "2028-02-29 09:00", "every year on 02-29 (02-28 in a common year) at 09:00 Europe/Moscow"],
  ] as const)("says where a day that a month lacks goes: %j from %s", (recurrence, anchor, expected) => {
    expect(describeScheduleRhythm(recurrence, anchor, MOSCOW)).toBe(expected);
  });

  it("has nothing to say about a one-time schedule", () => {
    expect(describeScheduleRhythm({ kind: "once" }, ANCHOR, MOSCOW)).toBeNull();
  });
});

describe("scheduleTiming", () => {
  const running = {
    nextRunAt: new Date("2026-12-21T09:00:00.000Z"),
    recurrence: { interval: 1, kind: "daily" as const },
    requestedNextRunAt: null,
    rhythmAnchorLocal: "2026-12-21 12:00",
    status: "leased" as const,
    timezone: MOSCOW,
  };

  it("shows the check a running wake-up set for itself and the rhythm that goes on from it", () => {
    const requested = new Date("2026-12-21T15:30:00.000Z");
    expect(scheduleTiming({ ...running, requestedNextRunAt: requested, rhythmAnchorLocal: ANCHOR })).toEqual({
      nextRunAt: requested,
      nextRunAtLocal: "2026-12-21 18:30:00 Europe/Moscow",
      repeats: "every day at 18:30 Europe/Moscow",
    });
  });

  it("does not pass the time of the run that is going for the next one", () => {
    expect(scheduleTiming(running)).toEqual({ repeats: "every day at 12:00 Europe/Moscow" });
  });

  it("names the next run of a schedule that waits, and no rhythm for a one-time one", () => {
    expect(scheduleTiming({ ...running, recurrence: { kind: "once" }, status: "active" })).toEqual({
      nextRunAt: running.nextRunAt,
      nextRunAtLocal: "2026-12-21 12:00:00 Europe/Moscow",
    });
  });
});
