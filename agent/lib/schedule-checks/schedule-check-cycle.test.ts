/**
 * The minute cycle of the checks the server makes for schedules (#638).
 *
 * Constructs covered:
 * - A quiet look is saved and starts nothing; a find starts a separate scenario in a session of its own, while a wake-up is
 *   queued by the repository.
 * - A look that threw is "nobody looked", never "nothing new", and one failed check leaves the others alone.
 * - A mail check looks into its author's or the family's mailbox; a script waits while its chat has no live
 *   conversation, and does not run where Bash is turned off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ClaimedAgentSchedule } from "../agent-schedules/claimed-agent-schedule.js";
import type { ScheduleCheckResult } from "./schedule-check-contract.js";
import { createScheduleCheckCycle, createScheduleLook } from "./schedule-check-cycle.js";
import type { DueScheduleCheck } from "./schedule-check-repository.js";

const NOW = new Date("2026-12-24T12:00:00Z");
const check = (scheduleId: string, overrides: Partial<DueScheduleCheck> = {}): DueScheduleCheck => ({
  authorUserId: "author", condition: "from:shop.example", conversationSessionId: null, executionContext: "isolated", familyId: "family", forumTopicId: null,
  groupId: null, kind: "mail", messageThreadId: null, revision: 1, role: "owner", scheduleId, scope: "personal",
  state: { everyMinutes: 5, position: { seen: 1 }, quietChecks: 0, trouble: null }, takenAt: NOW, telegramChatId: "101", telegramChatType: "private", timezone: "Europe/Moscow", ...overrides,
});
const FOUND: ScheduleCheckResult = { kind: "found", output: "new letters: 1", position: { seen: 2 } };

function cycle(looks: Record<string, Error | ScheduleCheckResult>, start: "busy" | "isolated" | "queued" = "isolated") {
  const repository = {
    claimDue: vi.fn(async () => Object.keys(looks).map((id) => check(id))),
    save: vi.fn(async () => undefined),
    startRun: vi.fn(async (due: DueScheduleCheck) =>
      start === "isolated" ? { job: { id: due.scheduleId } as ClaimedAgentSchedule, kind: start } : { kind: start }),
  };
  const startIsolated = vi.fn(async () => undefined);
  const run = createScheduleCheckCycle({
    look: async ({ scheduleId }) => {
      const result = looks[scheduleId]!;
      if (result instanceof Error) throw result;
      return result;
    },
    now: () => NOW, repository, startIsolated,
  });
  return { repository, run, startIsolated };
}

let info: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  error = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("schedule check cycle", () => {
  it("saves a quiet look and starts nothing", async () => {
    const { repository, run, startIsolated } = cycle({ a: { kind: "quiet", position: { seen: 1 } } });
    await expect(run()).resolves.toBe(1);
    expect(repository.save).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: "a" }), expect.objectContaining({ wake: null }), NOW);
    expect(repository.startRun).not.toHaveBeenCalled();
    expect(startIsolated).not.toHaveBeenCalled();
    expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({ code: "AGENT_SCHEDULE_CHECK", outcome: "quiet", result: "waiting", wake: null });
  });

  it.each([["isolated", 1], ["queued", 0], ["busy", 0]] as const)("starts what the repository leaves to it: %s", async (start, times) => {
    const { repository, run, startIsolated } = cycle({ a: FOUND }, start);
    await run();
    expect(repository.startRun).toHaveBeenCalledTimes(1);
    expect(repository.save).not.toHaveBeenCalled();
    expect(startIsolated).toHaveBeenCalledTimes(times);
    expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({ outcome: "found", result: start, wake: "fired" });
  });

  it("takes a look that threw for one nobody made", async () => {
    const { repository, run } = cycle({ a: new Error("runner is down") });
    await run();
    expect(repository.save).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ state: expect.objectContaining({ position: { seen: 1 }, trouble: expect.objectContaining({ kind: "unavailable" }) }) }), NOW,
    );
    expect(JSON.parse(error.mock.calls[0]![0] as string)).toMatchObject({ code: "AGENT_SCHEDULE_CHECK_UNAVAILABLE", scheduleId: "a" });
  });

  it("goes on with the others when one cannot be saved", async () => {
    const { repository, run, startIsolated } = cycle({ a: { kind: "quiet", position: null }, b: FOUND });
    repository.save.mockRejectedValueOnce(new Error("connection lost"));
    await expect(run()).resolves.toBe(2);
    expect(startIsolated).toHaveBeenCalledWith({ id: "b" }, NOW);
    expect(JSON.parse(error.mock.calls[0]![0] as string)).toMatchObject({ code: "AGENT_SCHEDULE_CHECK_DISPATCH_FAILED", scheduleId: "a" });
  });
});

describe("one look", () => {
  const dependencies = () => ({ chatSandbox: vi.fn(), mail: vi.fn(async () => FOUND), mayUse: vi.fn(async () => true), script: vi.fn(async () => FOUND) });

  it("looks into the mailbox the schedule belongs to", async () => {
    const parts = dependencies();
    await createScheduleLook(parts as never)(check("a", { scope: "family" }));
    expect(parts.mail).toHaveBeenCalledWith({ familyId: "family", scope: "family", userId: "author" }, "from:shop.example", { seen: 1 });
    expect(parts.chatSandbox).not.toHaveBeenCalled();
  });

  it("runs a script in its chat's sandbox, and nowhere when the chat has no conversation", async () => {
    const parts = dependencies();
    const look = createScheduleLook(parts as never);
    parts.chatSandbox.mockResolvedValueOnce(null);
    await expect(look(check("a", { condition: "true", kind: "script" }))).resolves.toEqual({ errorCode: "AGENT_SCHEDULE_CHECK_CHAT_UNAVAILABLE", kind: "unavailable" });
    expect(parts.script).not.toHaveBeenCalled();
    parts.mayUse.mockResolvedValueOnce(false);
    await expect(look(check("a", { condition: "true", kind: "script" }))).resolves.toEqual({ errorCode: "AGENT_SCHEDULE_CHECK_SCRIPT_TOOL_OFF", kind: "access_lost" });
    expect(parts.mayUse).toHaveBeenLastCalledWith("family", "bash");
    expect(parts.script).not.toHaveBeenCalled();
    const sandbox = { agentSessionId: "ses", applicationSessionId: "app", sandboxSessionId: "box" };
    parts.chatSandbox.mockResolvedValueOnce(sandbox);
    await look(check("a", { condition: "true", kind: "script" }));
    expect(parts.script).toHaveBeenCalledWith(expect.objectContaining({ sandbox, script: "true", telegramChatId: "101" }), { seen: 1 });
  });
});
