/**
 * The reminder copy slot of `manage_reminder` (#596).
 *
 * Constructs covered:
 * - Without a connector that shows reminders in a calendar, a written reminder reports no `calendarCopy`.
 * - The one connector with the slot answers `calendarCopy`.
 * - A failing slot reports `unknown` and logs `AGENT_CONNECTOR_REMINDER_COPY_FAILED`: the reminder is already
 *   written, so the call must not fail.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { FIXTURE_DECLARATION } from "../../connectors/test-support/fixture/connector.js";
import { load, setFixtureReminderCopy } from "../../connectors/test-support/fixture/runtime.js";
import { createReminderCopyField } from "./reminder-copy.js";

const AUTH = { familyId: "family-1", userId: "user-1" };
const REMINDER = { recurrence: null, scope: "personal" as const, status: "active" as const };
const FIXTURE = { declaration: FIXTURE_DECLARATION, folder: "/app/agent/connectors/test-support/fixture", runtime: load(), skills: [] };

afterEach(() => {
  setFixtureReminderCopy("fixture_will_show");
  vi.restoreAllMocks();
});

describe("reminder copy", () => {
  it("reports nothing without a connector that has the slot", async () => {
    await expect(createReminderCopyField([])(AUTH, REMINDER)).resolves.toEqual({});
  });

  it("reports what the connector answers", async () => {
    await expect(createReminderCopyField([FIXTURE])(AUTH, REMINDER)).resolves.toEqual({ calendarCopy: "fixture_will_show" });
  });

  it("reports unknown and logs when the slot fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    setFixtureReminderCopy(new Error("calendar store down"));

    await expect(createReminderCopyField([FIXTURE])(AUTH, REMINDER)).resolves.toEqual({ calendarCopy: "unknown" });
    expect(JSON.parse(String(error.mock.calls[0]![0]))).toMatchObject({
      code: "AGENT_CONNECTOR_REMINDER_COPY_FAILED",
      connector: "fixture",
    });
  });
});
