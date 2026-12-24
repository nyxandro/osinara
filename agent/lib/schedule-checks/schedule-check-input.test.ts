/**
 * A schedule's check as the model sets it (#638).
 *
 * Constructs covered:
 * - One of mail and script, with the interval; both, neither or a stray field is refused with an example, null takes the
 *   check away and an absent field leaves it.
 * - The schedule's own day beside a check: a quick rhythm, one rarer than a month and a day further than a month are refused.
 */
import { describe, expect, it } from "vitest";

import { readScheduleCheck, requireOwnDay, SCHEDULE_CHECK_EXAMPLES, scheduleCheckField } from "./schedule-check-input.js";

const NOW = new Date("2026-12-24T10:00:00Z");
const inDays = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
const REFUSED = expect.objectContaining({ code: "AGENT_SCHEDULE_CHECK_INPUT_INVALID" });

describe("the check field", () => {
  it("reads a mail search and a script, as its own examples say", () => {
    expect(readScheduleCheck(SCHEDULE_CHECK_EXAMPLES.mail)).toEqual({ condition: SCHEDULE_CHECK_EXAMPLES.mail.mail, everyMinutes: 5, kind: "mail" });
    expect(readScheduleCheck({ everyMinutes: 30, mail: "", script: "true" })).toEqual({ condition: "true", everyMinutes: 30, kind: "script" });
    for (const example of Object.values(SCHEDULE_CHECK_EXAMPLES)) expect(scheduleCheckField.safeParse(example).success).toBe(true);
  });

  it("tells an absent check from one to take away", () => {
    expect(readScheduleCheck(undefined)).toBeUndefined();
    expect(readScheduleCheck(null)).toBeNull();
  });

  it.each([
    [{ everyMinutes: 5 }, "ровно одно"],
    [{ everyMinutes: 5, mail: "from:a", script: "true" }, "ровно одно"],
    [{ everyMinutes: 4, mail: "from:a" }, "от 5 до 1440"],
    [{ mail: "from:a" }, "everyMinutes"],
    [{ everyMinutes: 5, mail: "from:a", until: "2027" }, "until"],
    [{ everyMinutes: 5, mail: "a".repeat(501) }, "не длиннее 500"],
    ["from:a", "объектом"],
  ])("refuses %j and names what is wrong", (raw, reason) => {
    expect(() => readScheduleCheck(raw)).toThrow(REFUSED);
    expect(() => readScheduleCheck(raw)).toThrow(reason);
  });
});

describe("the own day beside a check", () => {
  it.each([
    [{ kind: "once" }, 31],
    [{ interval: 1, kind: "daily" }, 1],
    [{ interval: 1, kind: "monthly" }, 30],
    [{ daysOfWeek: [1], interval: 2, kind: "weekly" }, 5],
  ] as const)("accepts %j", (recurrence, days) => {
    expect(() => requireOwnDay(recurrence as never, inDays(days), NOW)).not.toThrow();
  });

  it.each([
    [{ interval: 1, kind: "hourly" }, 1],
    [{ interval: 30, kind: "minutely" }, 1],
    [{ interval: 1, kind: "yearly" }, 1],
    [{ interval: 2, kind: "monthly" }, 1],
    [{ kind: "once" }, 32],
  ] as const)("refuses %j", (recurrence, days) => {
    expect(() => requireOwnDay(recurrence as never, inDays(days), NOW)).toThrow(REFUSED);
  });
});
