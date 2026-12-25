/**
 * Agent schedule tool contract tests.
 *
 * Constructs covered:
 * - Model-facing JSON Schema exposes actions and exact recurrence variants without a root union.
 * - Approval and execution share fail-closed semantic validation.
 * - `manage_agent_schedule.create`: routes a valid model payload into the repository boundary.
 * - `manage_agent_schedule.update`: ignores only proven MiniMax create-only sibling fields.
 * - ID-only actions reject every sibling field.
 * - Tool guidance publishes exact action payloads and forbids delete/recreate workarounds.
 * - `manage_agent_schedule.list`: pages through the schedules, changes nothing, and keeps the guidance
 *   on reading the last run; a list-only view serves a place that may only read them (#457).
 * - A check is tried before it is saved and joins the answer; the trial itself is covered in `schedule-check-trial.test.ts`.
 */
import type { ToolContext } from "../../runtime/tool.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { createSchedule, deleteSchedule, listSchedules, runScheduleNow, updateSchedule } = vi.hoisted(() => ({
  createSchedule: vi.fn(),
  deleteSchedule: vi.fn(),
  listSchedules: vi.fn(),
  runScheduleNow: vi.fn(),
  updateSchedule: vi.fn(),
}));

vi.mock("./agent-schedule-context.js", () => ({
  requireAgentScheduleAuthorization: () => ({
    familyId: "family-1",
    groupId: null,
    groupType: null,
    messageThreadId: null,
    role: "member",
    telegramChatId: "101",
    telegramChatType: "private",
    telegramUserId: "telegram-101",
    userId: "user-1",
  }),
}));
const { tryScheduleCheck } = vi.hoisted(() => ({ tryScheduleCheck: vi.fn() }));
vi.mock("../schedule-checks/schedule-check-trial.js", () => ({ tryScheduleCheck }));
vi.mock("./agent-schedule-repository.js", () => ({
  agentScheduleRepository: {
    create: createSchedule,
    delete: deleteSchedule,
    list: listSchedules,
    runNow: runScheduleNow,
    update: updateSchedule,
  },
}));

import manageAgentSchedule from "../tools/manage_agent_schedule.js";
import { AGENT_SCHEDULE_LIST_DEFAULT_LIMIT } from "./agent-schedule-config.js";
import { AGENT_SCHEDULE_LIST_VIEW } from "./agent-schedule-list-action.js";

// An ordinary turn of a person: a turn without one changes no schedule (`unattended-change.test.ts`).
const session = { auth: { current: null, initiator: null }, id: "session-1", turn: { id: "turn-1", sequence: 1 } };
const context = { callId: "call-1", session } as unknown as ToolContext;
const scheduleId = "00000000-0000-4000-8000-000000000001";
const validDailyCreatePayload = {
  action: "create",
  executionContext: "isolated",
  firstRunAt: "2026-07-15T23:33:00+03:00",
  recurrence: { interval: 1, kind: "daily" },
  scenarioPrompt: "Собери главные новости о новых ИИ-моделях за последние 24 часа.",
  scope: "personal",
  timezone: "Europe/Moscow",
  title: "Дайджест: новые модели ИИ",
  userRequest: "ежедневно в 23:33 МСК получать сводку про новые модели ИИ",
} as const;

beforeEach(() => {
  // The payloads name days of July and August 2026: a run time that has passed is refused.
  vi.useFakeTimers({ now: new Date("2026-07-15T12:00:00+03:00"), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("manage_agent_schedule", () => {
  beforeEach(() => {
    createSchedule.mockReset();
    deleteSchedule.mockReset();
    runScheduleNow.mockReset();
    updateSchedule.mockReset();
    createSchedule.mockResolvedValue({ id: "schedule-1" });
    deleteSchedule.mockResolvedValue(true);
    runScheduleNow.mockResolvedValue({ id: scheduleId });
    updateSchedule.mockResolvedValue({ id: scheduleId });
  });

  it("refuses a run time that has passed: in December a January day of the old year would run at once (#639)", async () => {
    vi.setSystemTime(new Date("2026-12-25T12:00:00+03:00"));
    const passed = "2026-01-09T12:00:00+03:00";

    await expect(manageAgentSchedule.execute({ ...validDailyCreatePayload, firstRunAt: passed }, context))
      .rejects.toMatchObject({
        contract: { category: "input", code: "AGENT_SCHEDULE_TIME_PASSED", reason: expect.stringContaining("2026-12-25"), retryable: true },
      });
    await expect(manageAgentSchedule.execute({ action: "update", id: scheduleId, nextRunAt: passed }, context))
      .rejects.toThrow(/AGENT_SCHEDULE_TIME_PASSED.*2026-12-25/u);
    expect(createSchedule).not.toHaveBeenCalled();
    expect(updateSchedule).not.toHaveBeenCalled();

    // «Прямо сейчас» is named as the turn began, and the turn may take a while.
    await manageAgentSchedule.execute({ ...validDailyCreatePayload, firstRunAt: "2026-12-25T11:50:00+03:00" }, context);
    await manageAgentSchedule.execute({ action: "update", id: scheduleId, nextRunAt: "2027-01-09T12:00:00+03:00" }, context);
    expect(createSchedule).toHaveBeenCalledOnce();
    expect(updateSchedule).toHaveBeenCalledOnce();
  });

  it("publishes an object root, machine-visible action enum, and exact recurrence variants", () => {
    const schema = manageAgentSchedule.inputSchema as z.ZodType;
    const jsonSchema = z.toJSONSchema(schema) as Record<string, unknown>;
    const properties = jsonSchema.properties as Record<string, Record<string, unknown>>;

    expect(jsonSchema).toMatchObject({ additionalProperties: false, type: "object" });
    expect(jsonSchema).not.toHaveProperty("anyOf");
    expect(jsonSchema).not.toHaveProperty("oneOf");
    expect(properties.action.enum).toEqual(["list", "create", "update", "pause", "resume", "run_now", "delete"]);
    expect(schema.safeParse({ ...validDailyCreatePayload, recurrence: { kind: "once" } }).success).toBe(true);
    expect(schema.safeParse({
      ...validDailyCreatePayload,
      recurrence: { daysOfWeek: [1, 5], interval: 2, kind: "weekly" },
    }).success).toBe(true);
    expect(schema.safeParse({ ...validDailyCreatePayload, recurrence: { kind: "daily" } }).success).toBe(false);
    expect(schema.safeParse({
      ...validDailyCreatePayload,
      recurrence: { daysOfWeek: [1], interval: 1, kind: "daily" },
    }).success).toBe(false);
    expect(schema.safeParse({ ...validDailyCreatePayload, recurrence: { interval: 1, kind: "once" } }).success).toBe(false);
    expect(schema.safeParse({ ...validDailyCreatePayload, recurrence: { interval: 1, kind: "secondly" } }).success).toBe(false);
  });

  it.each(["minutely", "hourly", "monthly", "yearly"] as const)(
    "creates and updates %s schedules through both schema and execution",
    async (kind) => {
      const recurrence = { interval: 1, kind };
      const schema = manageAgentSchedule.inputSchema as z.ZodType;
      expect(schema.safeParse({ ...validDailyCreatePayload, recurrence }).success).toBe(true);
      await manageAgentSchedule.execute({ ...validDailyCreatePayload, recurrence } as never, context);
      expect(createSchedule).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ recurrence }));
      await manageAgentSchedule.execute({ action: "update", id: scheduleId, recurrence } as never, context);
      expect(updateSchedule).toHaveBeenCalledWith(expect.anything(), scheduleId, expect.objectContaining({ recurrence }));
      for (const invalid of [{ interval: 0, kind }, { interval: 0.5, kind }, { interval: 1, kind, daysOfWeek: [1] }]) {
        expect(schema.safeParse({ ...validDailyCreatePayload, recurrence: invalid }).success).toBe(false);
        await expect(manageAgentSchedule.execute({ ...validDailyCreatePayload, recurrence: invalid } as never, context))
          .rejects.toMatchObject({ code: "AGENT_SCHEDULE_INPUT_INVALID" });
      }
    },
  );

  it("requires the agent to choose where the schedule runs and passes the choice through", async () => {
    const { executionContext: _executionContext, ...withoutContext } = validDailyCreatePayload;
    await expect(manageAgentSchedule.execute(withoutContext, context)).rejects.toThrow("executionContext");
    expect(createSchedule).not.toHaveBeenCalled();

    await manageAgentSchedule.execute({ ...validDailyCreatePayload, executionContext: "conversation", maxRuns: 6 }, context);
    expect(createSchedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ executionContext: "conversation", maxRuns: 6 }),
    );
  });

  it("routes a valid daily schedule payload into the repository", async () => {
    await expect(manageAgentSchedule.execute(validDailyCreatePayload, context)).resolves.toEqual({
      id: "schedule-1",
    });

    expect(createSchedule).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1" }),
      expect.objectContaining({
        firstRunAt: new Date("2026-07-15T20:33:00.000Z"),
        operationKey: "call-1",
        recurrence: { interval: 1, kind: "daily" },
        scope: "personal",
        timezone: "Europe/Moscow",
      }),
    );
  });

  it.each([10, null])("passes maxRuns=%s through create and limit-only update", async (maxRuns) => {
    const schema = manageAgentSchedule.inputSchema as z.ZodType;
    expect(schema.safeParse({ ...validDailyCreatePayload, maxRuns }).success).toBe(true);
    await manageAgentSchedule.execute({ ...validDailyCreatePayload, maxRuns }, context);
    expect(createSchedule).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ maxRuns }));
    await manageAgentSchedule.execute({ action: "update", id: scheduleId, maxRuns }, context);
    expect(updateSchedule).toHaveBeenCalledWith(expect.anything(), scheduleId, expect.objectContaining({ maxRuns }));
  });

  it.each([0, -1, 1.5, "10", 2_147_483_648])("rejects invalid maxRuns=%s before mutation", async (maxRuns) => {
    const payload = { ...validDailyCreatePayload, maxRuns };
    expect((manageAgentSchedule.inputSchema as z.ZodType).safeParse(payload).success).toBe(false);
    await expect(manageAgentSchedule.execute(payload as never, context)).rejects.toMatchObject({ code: "AGENT_SCHEDULE_LIMIT_INVALID" });
    expect(createSchedule).not.toHaveBeenCalled();
  });

  it("returns an actionable error when the model sends an empty payload", async () => {
    await expect(manageAgentSchedule.execute({} as never, context)).rejects.toMatchObject({
      contract: { code: "AGENT_SCHEDULE_INPUT_INVALID", reason: expect.stringContaining("Для manage_agent_schedule передайте action") },
    });
    expect(createSchedule).not.toHaveBeenCalled();
  });

  it("explains the exact recurrence shape when daily interval is missing", async () => {
    await expect(manageAgentSchedule.execute({
      ...validDailyCreatePayload,
      recurrence: { kind: "daily" },
    } as never, context)).rejects.toMatchObject({
      contract: {
        code: "AGENT_SCHEDULE_INPUT_INVALID",
        reason: expect.stringContaining('Для daily recurrence передайте recurrence: {"kind":"daily","interval":1}'),
      },
    });
    expect(createSchedule).not.toHaveBeenCalled();
  });

  it("never requests approval for schedule mutations", () => {
    expect(manageAgentSchedule.approval).toBeUndefined();
  });

  it("rejects unknown root and recurrence fields fail-closed", async () => {
    await expect(manageAgentSchedule.execute({ ...validDailyCreatePayload, firstRun: "tomorrow" } as never, context)).rejects.toThrowError(
      /AGENT_SCHEDULE_INPUT_INVALID.*firstRun/u,
    );
    await expect(manageAgentSchedule.execute({
      ...validDailyCreatePayload,
      recurrence: { interval: 1, kind: "daily", unit: "days" },
    } as never, context)).rejects.toThrowError(/AGENT_SCHEDULE_INPUT_INVALID.*unit/u);
  });

  it("ignores only known create-only siblings materialized by MiniMax on update", async () => {
    await expect(manageAgentSchedule.execute({
      action: "update",
      firstRunAt: "2026-08-02T10:00:00+03:00",
      id: scheduleId,
      nextRunAt: "2026-08-03T10:00:00+03:00",
      scope: "family",
      timezone: "Europe/Moscow",
    }, context)).resolves.toEqual({ id: scheduleId });

    expect(updateSchedule).toHaveBeenCalledWith(
      expect.anything(),
      scheduleId,
      {
        nextRunAt: new Date("2026-08-03T07:00:00.000Z"),
        operationKey: "call-1",
        recurrence: undefined,
        scenarioPrompt: undefined,
        title: undefined,
        userRequest: undefined,
      },
    );
  });

  it.each(["delete", "pause", "resume", "run_now"] as const)(
    "keeps action=%s id-only even for known shared sibling fields",
    async (action) => {
      await expect(manageAgentSchedule.execute({ action, id: scheduleId, timezone: "Europe/Moscow" }, context)).rejects.toMatchObject({
        contract: { code: "AGENT_SCHEDULE_INPUT_INVALID", reason: expect.stringContaining(`action=${action} содержит неизвестные поля: timezone`) },
      });
    },
  );

  it("documents exact create, update, and id-only payloads without a delete/recreate workaround", () => {
    expect(manageAgentSchedule.description).toContain('Create payload: {"action":"create"');
    expect(manageAgentSchedule.description).toContain("Update passes id and only the fields that change");
    expect(manageAgentSchedule.description).toContain(
      "Pause, resume, run_now and delete pass only action and id",
    );
    expect(manageAgentSchedule.description).toContain("keep the id instead of deleting and re-creating");
  });
});

describe("manage_agent_schedule list", () => {
  beforeEach(() => {
    for (const method of [createSchedule, deleteSchedule, listSchedules, runScheduleNow, updateSchedule]) method.mockReset();
    listSchedules.mockResolvedValue({ items: [], nextCursor: null });
  });

  it("pages through the schedules and changes nothing", async () => {
    await expect(manageAgentSchedule.execute({ action: "list" } as never, context))
      .resolves.toEqual({ items: [], nextCursor: null });
    await manageAgentSchedule.execute({ action: "list", cursor: "next", limit: 5 } as never, context);

    expect(listSchedules.mock.calls.map((call) => call[1])).toEqual([
      { limit: AGENT_SCHEDULE_LIST_DEFAULT_LIMIT },
      { cursor: "next", limit: 5 },
    ]);
    for (const method of [createSchedule, deleteSchedule, runScheduleNow, updateSchedule]) expect(method).not.toHaveBeenCalled();
  });

  it("refuses a list call with a field of another action", async () => {
    await expect(manageAgentSchedule.execute({ action: "list", id: scheduleId } as never, context))
      .rejects.toMatchObject({ code: "AGENT_SCHEDULE_INPUT_INVALID" });
    expect(listSchedules).not.toHaveBeenCalled();
  });

  it("keeps the guidance on reading the last run, in the tool and in the list-only view", () => {
    for (const description of [manageAgentSchedule.description, AGENT_SCHEDULE_LIST_VIEW.description]) {
      expect(description).toContain("lastRun.executionStatus");
      expect(description).toContain("nextRunAtLocal");
    }
  });

  it("offers a list-only view whose schema knows no other action", () => {
    const schema = AGENT_SCHEDULE_LIST_VIEW.inputSchema as z.ZodType;
    expect(schema.safeParse({ action: "list", limit: 5 }).success).toBe(true);
    expect(schema.safeParse({ action: "delete", id: scheduleId }).success).toBe(false);
    expect(AGENT_SCHEDULE_LIST_VIEW.description).not.toMatch(/\bcreate\b|\bdelete\b/u);
  });
});

describe("manage_agent_schedule checks", () => {
  const check = { everyMinutes: 5, mail: "from:support@shop.example" };
  const spec = { condition: check.mail, everyMinutes: 5, kind: "mail" };
  const tried = { check: { firstLook: { at: new Date(), position: { seen: 1 } }, spec }, report: { firstLook: { matchesLastWeek: 2 } } };

  beforeEach(() => {
    for (const method of [createSchedule, updateSchedule, tryScheduleCheck]) method.mockReset();
    createSchedule.mockResolvedValue({ id: "schedule-1" });
    updateSchedule.mockResolvedValue({ id: scheduleId });
    tryScheduleCheck.mockResolvedValue(tried);
  });

  it("tries a check before it is saved and shows what is there already", async () => {
    await expect(manageAgentSchedule.execute({ ...validDailyCreatePayload, check }, context))
      .resolves.toEqual({ firstLook: { matchesLastWeek: 2 }, id: "schedule-1" });

    expect(tryScheduleCheck).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ action: "create", check: spec, firstRunAt: new Date("2026-07-15T20:33:00.000Z"), scope: "personal" }),
      expect.objectContaining({ operationKey: "call-1" }),
    );
    expect(createSchedule).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ check: tried.check }));
  });

  it("reminds of a check left out where the schedule may be waiting for something, and only there", async () => {
    const waiting = { ...validDailyCreatePayload, executionContext: "conversation", maxRuns: 6 } as const;
    await expect(manageAgentSchedule.execute(waiting, context)).resolves.toMatchObject({ checkNote: expect.stringContaining("No check is set") });
    await expect(manageAgentSchedule.execute({ ...validDailyCreatePayload, recurrence: { interval: 1, kind: "monthly" } }, context))
      .resolves.toHaveProperty("checkNote");
    await expect(manageAgentSchedule.execute({ ...waiting, check }, context)).resolves.not.toHaveProperty("checkNote");
    await expect(manageAgentSchedule.execute(validDailyCreatePayload, context)).resolves.not.toHaveProperty("checkNote");
  });

  it("saves nothing when the check is refused", async () => {
    tryScheduleCheck.mockRejectedValue(new Error("refused"));
    await expect(manageAgentSchedule.execute({ ...validDailyCreatePayload, check }, context)).rejects.toThrow("refused");
    await expect(manageAgentSchedule.execute({ action: "update", check, id: scheduleId }, context)).rejects.toThrow("refused");
    expect(createSchedule).not.toHaveBeenCalled();
    expect(updateSchedule).not.toHaveBeenCalled();
  });

  it("takes a check away with null, trying nothing, and leaves it alone when the field is absent", async () => {
    await manageAgentSchedule.execute({ action: "update", check: null, id: scheduleId }, context);
    expect(updateSchedule).toHaveBeenLastCalledWith(expect.anything(), scheduleId, expect.objectContaining({ check: null }));
    await manageAgentSchedule.execute({ action: "update", id: scheduleId, title: "Другое" }, context);
    expect(updateSchedule.mock.lastCall![2]).not.toHaveProperty("check");
    await manageAgentSchedule.execute({ ...validDailyCreatePayload, check: null }, context);
    expect(createSchedule.mock.lastCall![1]).not.toHaveProperty("check");
    expect(tryScheduleCheck).not.toHaveBeenCalled();
  });

  it("refuses a check of both kinds or of neither with an example of each", async () => {
    for (const wrong of [{ everyMinutes: 5 }, { ...check, script: "true" }]) {
      await expect(manageAgentSchedule.execute({ ...validDailyCreatePayload, check: wrong }, context))
        .rejects.toMatchObject({ contract: { code: "AGENT_SCHEDULE_CHECK_INPUT_INVALID", reason: expect.stringContaining("ровно одно") } });
    }
    expect(tryScheduleCheck).not.toHaveBeenCalled();
  });
});
