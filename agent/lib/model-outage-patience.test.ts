/**
 * How long a turn waits for a model that does not answer.
 *
 * Constructs covered:
 * - A run by schedule waits until an hour after its scheduled time, whichever of its calls failed and whenever the
 *   outage began, so a delegated child and its parent share one end; a run late already waits as a chat does.
 * - A chat, a wake-up in a conversation and a button pressed inside a scenario keep the two minutes: the person or
 *   the chat's queue waits behind them.
 * - An update of the application ends the long wait.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { modelOutagePatience } from "./model-outage-patience.js";
import { isRuntimeUpdateWaiting } from "./runtime-maintenance.js";

vi.mock("./runtime-maintenance.js", () => ({ isRuntimeUpdateWaiting: vi.fn() }));

const MINUTE = 60_000;
const SCHEDULED_AT = Date.parse("2026-12-22T07:00:00.000Z");
const principal = (attributes: Record<string, unknown>) =>
  ({ attributes, authenticator: "telegram", principalId: "user-1", principalType: "user" }) as never;
const session = (current: Record<string, unknown>, initiator = current) =>
  ({ auth: { current: principal(current), initiator: principal(initiator) }, id: "ses_1", turn: { id: "turn_1", kind: "scheduled", sequence: 1 } }) as never;
const SCENARIO = { role: "owner", scheduledRunId: "run-1", scheduleScheduledFor: "2026-12-22T07:00:00.000Z" };

beforeEach(() => { vi.spyOn(console, "info").mockImplementation(() => undefined); });
afterEach(() => vi.restoreAllMocks());

describe("modelOutagePatience", () => {
  it("lets a run by schedule wait until an hour after its scheduled time", () => {
    const patience = modelOutagePatience({ session: session(SCENARIO) });
    for (const minutes of [0, 5, 40]) expect(patience.until(SCHEDULED_AT + minutes * MINUTE)).toBe(SCHEDULED_AT + 60 * MINUTE);
    expect(patience.until(SCHEDULED_AT + 90 * MINUTE)).toBe(SCHEDULED_AT + 92 * MINUTE);
    expect(patience.outlastsBrokenAnswers).toBe(true);
  });

  it.each([
    ["a person's message", session({ role: "owner" })],
    ["a wake-up in the conversation", session({ conversationScheduleRunId: "run-1", role: "owner" })],
    ["a button pressed inside a scenario", session({ role: "owner", telegramApprovalContinuation: "true" }, SCENARIO)],
  ])("keeps two minutes for %s", (_name, context) => {
    const patience = modelOutagePatience({ session: context });
    expect(patience.until(SCHEDULED_AT)).toBe(SCHEDULED_AT + 2 * MINUTE);
    expect(patience.outlastsBrokenAnswers).toBe(false);
  });

  it("ends the wait of a scenario when an update is waiting", async () => {
    const { mayWait } = modelOutagePatience({ session: session(SCENARIO) });
    vi.mocked(isRuntimeUpdateWaiting).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await mayWait!()).toBe(true);
    expect(await mayWait!()).toBe(false);
  });
});
