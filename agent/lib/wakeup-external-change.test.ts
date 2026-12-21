/**
 * The log line of a wake-up's change in a connected service (#618).
 *
 * Constructs covered:
 * - A wake-up's change is logged with its connector, action and schedule; a live turn's is not.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { noteWakeupExternalChange } from "./wakeup-external-change.js";

function session(attributes: Record<string, string>, kind: "conversation" | "wakeup") {
  return {
    auth: {
      current: { attributes, authenticator: "telegram", principalId: "user-1", principalType: "user" as const },
      initiator: null,
    },
    turn: { id: "turn-1", kind, sequence: 1 },
  };
}

describe("noteWakeupExternalChange", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs a wake-up's change without its content", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    noteWakeupExternalChange(session({ conversationScheduleId: "schedule-1", conversationScheduleRunId: "run-1" }, "wakeup"),
      { action: "gmail +send", connector: "mail" });
    expect(JSON.parse(info.mock.calls[0]![0] as string)).toEqual({
      action: "gmail +send", code: "AGENT_WAKEUP_EXTERNAL_CHANGE", connector: "mail", scheduleId: "schedule-1",
    });
  });

  it("takes a connector's caller built from the same turn", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const caller = { familyId: "family-1", role: "owner", zone: "private" } as const;
    noteWakeupExternalChange({ ...caller, presence: "wakeup", scenario: { kind: "wakeup", runId: "run-1", scheduleId: "schedule-1", title: null } },
      { action: "send", connector: "chat" });
    noteWakeupExternalChange({ ...caller, presence: "live" }, { action: "send", connector: "chat" });
    expect(info).toHaveBeenCalledTimes(1);
    expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({ connector: "chat", scheduleId: "schedule-1" });
  });

  it("logs nothing for a person's own turn", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    noteWakeupExternalChange(session({}, "conversation"), { action: "gmail +send", connector: "mail" });
    expect(info).not.toHaveBeenCalled();
  });
});
