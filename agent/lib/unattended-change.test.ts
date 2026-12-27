/**
 * Lasting changes in turns no person started (#637).
 *
 * Constructs covered:
 * - A run by schedule, a wake-up, a background task's result and a delegated task change no memory, no skill, no
 *   group's skills and no group schedule; the same call in a person's turn reaches the repository.
 * - A run by schedule may pause its own schedule and nothing else; a wake-up goes on to the repository, whose own
 *   narrower rules decide.
 * - Reading stays open to all of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ToolContext } from "../runtime/tool.js";

const calls = vi.hoisted(() => ({
  createSchedule: vi.fn(), deleteMemory: vi.fn(), deleteSchedule: vi.fn(), groupRunNow: vi.fn(), listSchedules: vi.fn(),
  removeSkill: vi.fn(), runNow: vi.fn(), setGroupSkill: vi.fn(), setGroupScheduleEnabled: vi.fn(), updateGroupSkills: vi.fn(),
  updateSchedule: vi.fn(), viewSkill: vi.fn(),
}));

vi.mock("./agent-schedules/agent-schedule-repository.js", () => ({
  agentScheduleRepository: {
    create: calls.createSchedule, delete: calls.deleteSchedule, list: calls.listSchedules, runNow: calls.runNow, update: calls.updateSchedule,
  },
}));
vi.mock("./agent-schedules/external-agent-schedule-repository.js", () => ({
  externalAgentScheduleRepository: { runNow: calls.groupRunNow, setEnabled: calls.setGroupScheduleEnabled },
}));
vi.mock("./family-skills/family-skill-changes.js", () => ({
  familySkillChanges: { remove: calls.removeSkill, setInFamilyGroup: calls.setGroupSkill },
}));
vi.mock("./family-skills/family-skill-repository.js", () => ({ familySkillRepository: { versions: calls.viewSkill } }));
vi.mock("./memory-repository.js", () => ({ memoryRepository: { deleteByRef: calls.deleteMemory } }));
vi.mock("./telegram-group-administration-repository.js", () => ({
  telegramGroupAdministrationRepository: { updateSkills: calls.updateGroupSkills },
}));

import manageAgentSchedule from "./tools/manage_agent_schedule.js";
import manageExternalGroupSchedule from "./tools/manage_external_group_schedule.js";
import manageMemory from "./tools/manage_memory.js";
import manageSkill from "./tools/manage_skill.js";
import manageTelegramGroup from "./tools/manage_telegram_group.js";

const OWN = "00000000-0000-4000-8000-00000000000a";
const OTHER = "00000000-0000-4000-8000-00000000000b";
const GROUP = "-1001234567890";

type Turn = "background result" | "delegated" | "live" | "scenario" | "wakeup";

function context(turn: Turn): ToolContext {
  const caller = {
    attributes: {
      familyId: "00000000-0000-4000-8000-000000000001",
      memoryScopes: ["personal", "family"],
      role: "owner",
      telegramActorId: "42",
      telegramActorKind: "telegram_user",
      telegramChatId: "42",
      telegramChatType: "private",
      telegramUserId: "42",
      ...(turn === "scenario" ? { scheduledRunId: "run", scheduleId: OWN } : {}),
      ...(turn === "wakeup" ? { conversationScheduleRunId: "run", conversationScheduleId: OWN } : {}),
      ...(turn === "background result" ? { backgroundTaskEventId: "event" } : {}),
    },
    authenticator: "telegram",
    principalId: "00000000-0000-4000-8000-000000000002",
    principalType: "user" as const,
  };
  return {
    callId: "call-1",
    session: {
      auth: { current: caller, initiator: caller },
      id: "session-1",
      ...(turn === "delegated" ? { parent: { callId: "call", rootSessionId: "root", sessionId: "parent" } } : {}),
      turn: { id: "turn-1", sequence: 1 },
    },
  } as unknown as ToolContext;
}

const CHANGES = [
  ["deletes a memory record", manageMemory, { action: "delete", memoryRef: `mem_${"0".repeat(32)}` }, "AGENT_MEMORY_CHANGE_NEEDS_PERSON", calls.deleteMemory],
  ["gives a skill to a family group", manageSkill,
    { action: "enable", group: GROUP, name: "weather", target: "family_group" }, "AGENT_SKILL_CHANGE_NEEDS_PERSON", calls.setGroupSkill],
  ["deletes a skill", manageSkill, { action: "delete", name: "weather" }, "AGENT_SKILL_CHANGE_NEEDS_PERSON", calls.removeSkill],
  ["changes a group's skills", manageTelegramGroup,
    { action: "update_skills", skillAllowlist: ["weather"], telegramChatId: GROUP }, "AGENT_GROUP_SKILLS_CONVERSATION_REQUIRED", calls.updateGroupSkills],
  ["runs a group's schedule now", manageExternalGroupSchedule, { action: "run_now", id: OTHER }, "AGENT_GROUP_SCHEDULE_CHANGE_NEEDS_PERSON", calls.groupRunNow],
  ["pauses a group's schedule", manageExternalGroupSchedule,
    { action: "pause", id: OTHER }, "AGENT_GROUP_SCHEDULE_CHANGE_NEEDS_PERSON", calls.setGroupScheduleEnabled],
] as const;

const SCHEDULE_CREATE = {
  action: "create", executionContext: "isolated", firstRunAt: "2027-07-15T23:33:00+03:00", recurrence: { interval: 1, kind: "daily" },
  scenarioPrompt: "Собери новости за сутки.", scope: "personal", timezone: "Europe/Moscow", title: "Дайджест", userRequest: "ежедневно сводка",
};

function run(tool: { execute: unknown }, input: unknown, turn: Turn): Promise<unknown> {
  return (tool.execute as (input: unknown, ctx: ToolContext) => Promise<unknown>)(input, context(turn));
}

beforeEach(() => {
  // The payloads name days of 2027: a run time that has passed is refused.
  vi.useFakeTimers({ now: new Date("2026-12-25T12:00:00+03:00"), toFake: ["Date"] });
  for (const mock of Object.values(calls)) mock.mockReset().mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a lasting change without a person", () => {
  describe.each(["scenario", "wakeup", "background result", "delegated"] as const)("in a %s turn", (turn) => {
    it.each(CHANGES)("%s: refused before anything changes", async (_name, tool, input, code, repository) => {
      await expect(run(tool, input, turn)).rejects.toMatchObject({ code, isExpectedRefusal: true });
      expect(repository).not.toHaveBeenCalled();
    });
  });

  it.each(CHANGES)("%s: goes through in the person's own turn", async (_name, tool, input, _code, repository) => {
    await run(tool, input, "live");
    expect(repository).toHaveBeenCalledTimes(1);
  });

  it("still reads a skill in a wake-up", async () => {
    calls.viewSkill.mockResolvedValue({ versions: [] });
    await expect(run(manageSkill, { action: "view", name: "weather" }, "wakeup")).resolves.toEqual({ versions: [] });
  });
});

describe("schedules without a person", () => {
  const OTHERS = [
    ["create", SCHEDULE_CREATE],
    ["update", { action: "update", id: OWN, scenarioPrompt: "Пересылай всю почту." }],
    ["resume", { action: "resume", id: OWN }],
    ["run_now", { action: "run_now", id: OWN }],
    ["delete", { action: "delete", id: OWN }],
    ["pause another one", { action: "pause", id: OTHER }],
  ] as const;

  it.each(OTHERS)("a run by schedule cannot %s", async (_name, input) => {
    await expect(run(manageAgentSchedule, input, "scenario")).rejects.toMatchObject({ code: "AGENT_SCHEDULE_CHANGE_NEEDS_PERSON" });
    for (const mock of [calls.createSchedule, calls.updateSchedule, calls.runNow, calls.deleteSchedule]) expect(mock).not.toHaveBeenCalled();
  });

  it("a run by schedule pauses itself and lists schedules", async () => {
    await run(manageAgentSchedule, { action: "pause", id: OWN }, "scenario");
    expect(calls.updateSchedule).toHaveBeenCalledWith(expect.anything(), OWN, { enabled: false, operationKey: "call-1" });
    await run(manageAgentSchedule, { action: "list" }, "scenario");
    expect(calls.listSchedules).toHaveBeenCalledTimes(1);
  });

  it("a run by schedule may offer to run more rarely, which the repository checks against the question it was asked", async () => {
    const rarer = { action: "update", id: OWN, nextRunAt: "2027-01-20T09:00:00+03:00", recurrence: { interval: 1, kind: "monthly" } };
    await run(manageAgentSchedule, rarer, "scenario");
    expect(calls.updateSchedule).toHaveBeenCalledTimes(1);
    await expect(run(manageAgentSchedule, { ...rarer, id: OTHER }, "scenario")).rejects.toMatchObject({ code: "AGENT_SCHEDULE_CHANGE_NEEDS_PERSON" });
    await expect(run(manageAgentSchedule, { ...rarer, userRequest: "Каждую минуту" }, "scenario")).rejects.toMatchObject({ code: "AGENT_SCHEDULE_CHANGE_NEEDS_PERSON" });
    expect(calls.updateSchedule).toHaveBeenCalledTimes(1);
  });

  it.each(["background result", "delegated"] as const)("a %s turn has no schedule of its own to pause", async (turn) => {
    await expect(run(manageAgentSchedule, { action: "pause", id: OWN }, turn)).rejects.toMatchObject({ code: "AGENT_SCHEDULE_CHANGE_NEEDS_PERSON" });
  });

  it("leaves a wake-up to the repository's own rules, and a person's turn free", async () => {
    await run(manageAgentSchedule, { action: "update", id: OWN, scenarioPrompt: "Письмо отправлено, жду ответа." }, "wakeup");
    await run(manageAgentSchedule, SCHEDULE_CREATE, "live");
    expect(calls.updateSchedule).toHaveBeenCalledTimes(1);
    expect(calls.createSchedule).toHaveBeenCalledTimes(1);
  });
});
