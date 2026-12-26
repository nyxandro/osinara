/**
 * Current-time context and model-facing tool tests.
 *
 * Constructs covered:
 * - `formatCurrentTimeContext`: emits a trusted turn-start snapshot on the chat's clock.
 * - `get_current_time`: returns configured or explicitly requested local civil time.
 * - Invalid IANA timezones fail with a stable actionable error.
 */
import type { ToolContext } from "../runtime/tool.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  findUserTimezone: vi.fn(),
  requireReminderAuthorization: vi.fn(() => ({
    familyId: "family-1",
    userId: "user-1",
  })),
}));

vi.mock("./current-time-repository.js", () => ({
  currentTimeRepository: { findUserTimezone: dependencies.findUserTimezone },
}));
vi.mock("./reminders/reminder-context.js", () => ({
  requireReminderAuthorization: dependencies.requireReminderAuthorization,
}));

import getCurrentTime from "./tools/get_current_time.js";
import { formatCurrentTimeContext } from "./current-time.js";

const context = { callId: "call-1", session: { auth: { current: null } } } as ToolContext;

describe("formatCurrentTimeContext", () => {
  it("shows the clock and the day of the chat", () => {
    expect(formatCurrentTimeContext(new Date("2026-12-26T21:29:49.000Z"), "Europe/Moscow")).toBe([
      "<current_time>",
      "now: 2026-12-27T00:29:49+03:00",
      "weekday: Sunday",
      "timezone: Europe/Moscow",
      "precision: turn_start",
      "</current_time>",
    ].join("\n"));
  });

  it("says that the time is UTC while the person's timezone is unknown", () => {
    const context = formatCurrentTimeContext(new Date("2026-12-26T21:29:49.000Z"), null);

    expect(context).toContain("now: 2026-12-26T21:29:49+00:00\nweekday: Saturday\ntimezone: unknown; this is UTC");
  });
});

describe("get_current_time", () => {
  it.each([false, true])("uses group time without a personal account (child=%s)", async (child) => {
    const external = {
      ...context,
      parent: child ? { session: { id: "parent" } } : null,
      session: { auth: { current: {
        attributes: { groupType: "external", memoryScopes: ["group"] },
        principalType: "service", principalId: "telegram-bot-1",
      } } },
    } as unknown as ToolContext;
    await expect(getCurrentTime.execute({}, external)).resolves.toMatchObject({
      capturedAt: "2026-07-30T15:24:18.000Z", localTime: "18:24:18",
      timezone: "Europe/Moscow", timezoneSource: "group_config",
    });
    await expect(getCurrentTime.execute({ timezone: "Asia/Tokyo" }, external)).resolves.toMatchObject({
      localTime: "00:24:18", timezoneSource: "explicit",
    });
    expect(dependencies.requireReminderAuthorization).not.toHaveBeenCalled();
    expect(dependencies.findUserTimezone).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T15:24:18.000Z"));
    dependencies.findUserTimezone.mockReset();
    dependencies.requireReminderAuthorization.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns current civil time in the configured user timezone", async () => {
    dependencies.findUserTimezone.mockResolvedValue("Europe/Moscow");

    await expect(getCurrentTime.execute({}, context)).resolves.toEqual({
      capturedAt: "2026-07-30T15:24:18.000Z",
      localDate: "2026-07-30",
      localTime: "18:24:18",
      timezone: "Europe/Moscow",
      timezoneSource: "user_settings",
      utcOffset: "+03:00",
      weekday: "четверг",
    });
  });

  it("uses an explicit IANA timezone without reading user settings", async () => {
    await expect(getCurrentTime.execute({ timezone: "Asia/Tokyo" }, context)).resolves.toEqual({
      capturedAt: "2026-07-30T15:24:18.000Z",
      localDate: "2026-07-31",
      localTime: "00:24:18",
      timezone: "Asia/Tokyo",
      timezoneSource: "explicit",
      utcOffset: "+09:00",
      weekday: "пятница",
    });
    expect(dependencies.findUserTimezone).not.toHaveBeenCalled();
  });

  it("returns the UTC date and weekday without inventing local time when timezone is not configured", async () => {
    dependencies.findUserTimezone.mockResolvedValue(null);

    await expect(getCurrentTime.execute({}, context)).resolves.toEqual({
      capturedAt: "2026-07-30T15:24:18.000Z",
      localDate: null,
      localTime: null,
      note: "The person's timezone is unknown: utcDate and utcWeekday are for UTC, and the local date may differ near midnight.",
      timezone: null,
      timezoneSource: "not_configured",
      utcDate: "2026-07-30",
      utcOffset: null,
      utcWeekday: "четверг",
      weekday: null,
    });
  });

  it("goes by the schedule's zone in its run while the person has saved none", async () => {
    dependencies.findUserTimezone.mockResolvedValue(null);
    const run = { ...context, session: { auth: { current: { attributes: { scheduleTimezone: "Asia/Tomsk" } } } } } as unknown as ToolContext;

    await expect(getCurrentTime.execute({}, run)).resolves.toMatchObject({ localTime: "22:24:18", timezone: "Asia/Tomsk", timezoneSource: "schedule" });
  });

  it("rejects an unknown timezone with a stable error", async () => {
    await expect(
      getCurrentTime.execute({ timezone: "Mars/Olympus" }, context),
    ).rejects.toThrowError(
      "AGENT_CURRENT_TIME_TIMEZONE_INVALID: Укажите корректный IANA timezone, например Europe/Moscow",
    );
    expect(dependencies.findUserTimezone).not.toHaveBeenCalled();
  });
});
