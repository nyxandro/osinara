/**
 * Owner-only external-group schedule tool tests.
 *
 * Constructs covered:
 * - Read-only status does not require approval and lists only owner-managed external schedules.
 * - Create and update wait for the owner's button: they decide what is published into a group, and a
 *   delegated child reading untrusted pages can call them too. Stopping or removing needs no button.
 * - Create forwards an explicit destination, capability subset, and history window.
 * - Invalid schema and action semantics become model-readable denials before execution.
 * - Mutations use opaque schedule IDs and never accept model-selected family or group IDs.
 */
import type { ToolContext } from "../runtime/tool.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

const dependencies = vi.hoisted(() => ({
  create: vi.fn(),
  list: vi.fn(),
  owner: vi.fn(),
  update: vi.fn(),
}));

vi.mock("./agent-schedules/external-agent-schedule-repository.js", () => ({
  externalAgentScheduleRepository: {
    create: dependencies.create,
    list: dependencies.list,
    update: dependencies.update,
  },
}));
vi.mock("./family-context.js", () => ({
  requirePrivateTelegramOwner: dependencies.owner,
}));

import manageExternalGroupSchedule from "./tools/manage_external_group_schedule.js";

function approvalFor(toolInput: unknown): unknown {
  return (manageExternalGroupSchedule.approval as (context: never) => unknown)(
    { toolInput } as never,
  );
}

// An ordinary turn of a person: a turn without one changes no schedule (`unattended-change.test.ts`).
const session = { auth: { current: null, initiator: null }, id: "session-1", turn: { id: "turn-1", sequence: 1 } };
const context = { callId: "call-1", session } as unknown as ToolContext;

describe("manage_external_group_schedule", () => {
  beforeEach(() => {
    dependencies.create.mockReset();
    dependencies.list.mockReset();
    dependencies.owner.mockReset();
    dependencies.update.mockReset();
    dependencies.owner.mockReturnValue({ familyId: "family-1", userId: "owner-1" });
  });

  it("lists schedules without approval from the verified owner scope", async () => {
    dependencies.list.mockResolvedValue({ items: [], total: 0 });
    const input = { action: "status" } as const;

    expect(await approvalFor(input))
      .toBe("not-applicable");
    await expect(manageExternalGroupSchedule.execute(input, context)).resolves.toEqual({
      items: [],
      total: 0,
    });
    expect(dependencies.list).toHaveBeenCalledWith({
      familyId: "family-1",
      requestedBy: "owner-1",
      telegramChatId: null,
    });
  });

  it("creates a weekly group automation with an explicit retained-history window", async () => {
    const input = {
      action: "create",
      capabilityAllowlist: ["search_memories"],
      firstRunAt: "2026-08-17T09:00:00+03:00",
      historyWindowDays: 7,
      maxRuns: 10,
      recurrence: { daysOfWeek: [1], interval: 1, kind: "weekly" },
      scenarioPrompt: "Прочитай весь снимок истории, подготовь HTML-выжимку и отправь файл в чат.",
      telegramChatId: "-1001234567890",
      timezone: "Europe/Moscow",
      title: "Недельная HTML-выжимка",
      userRequest: "Каждый понедельник присылай HTML-выжимку обсуждения за неделю",
    } as const;
    dependencies.create.mockResolvedValue({ id: "schedule-1", scope: "group" });
    // A file the run shows goes out with its answer, and images are open to every run: neither old
    // grant is offered.
    for (const capability of ["send_workspace_file", "inspect_workspace_image"]) {
      expect((manageExternalGroupSchedule.inputSchema as z.ZodType).safeParse({ ...input, capabilityAllowlist: [capability] }).success)
        .toBe(false);
    }

    expect(await approvalFor(input))
      .toBe("user-approval");
    await manageExternalGroupSchedule.execute({
      ...input,
      capabilityAllowlist: [...input.capabilityAllowlist],
      recurrence: { ...input.recurrence, daysOfWeek: [...input.recurrence.daysOfWeek] },
    }, context);

    expect(dependencies.create).toHaveBeenCalledWith(
      { familyId: "family-1", requestedBy: "owner-1" },
      expect.objectContaining({
        capabilityAllowlist: ["search_memories"],
        firstRunAt: new Date("2026-08-17T06:00:00.000Z"),
        historyWindowDays: 7,
        maxRuns: 10,
        operationKey: "call-1",
        telegramChatId: "-1001234567890",
        timezone: "Europe/Moscow",
      }),
    );
  });

  it.each(["pause", "resume", "run_now", "delete"] as const)("lets %s run without the owner's button", async (action) => {
    const input = { action, id: "00000000-0000-4000-8000-000000000001" };

    expect(await approvalFor(input)).toBe("not-applicable");
  });

  it("lets schema-invalid input through approval to the execution check", () => {
    // A denial here would read as the owner's refusal and end the attempt instead of a correction.
    expect(approvalFor(undefined)).toBe("not-applicable");
  });

  it.each([3, null])("updates only maxRuns=%s through semantic validation", async (maxRuns) => {
    const id = "00000000-0000-4000-8000-000000000001";
    const input = { action: "update" as const, id, maxRuns };
    expect(await approvalFor(input)).toBe("user-approval");
    await manageExternalGroupSchedule.execute(input, context);
    expect(dependencies.update).toHaveBeenCalledWith(expect.anything(), id, expect.objectContaining({ maxRuns }));
  });

  it.each(["minutely", "hourly", "monthly", "yearly"])("creates %s external automations", async (kind) => {
    const input = {
      action: "create", capabilityAllowlist: [], firstRunAt: "2026-09-12T18:00:00+03:00",
      recurrence: { kind, interval: 1 }, scenarioPrompt: "Проверь ресурс", telegramChatId: "-1001234567890",
      timezone: "Europe/Moscow", title: "Проверка", userRequest: "Проверяй по расписанию",
    };
    expect(await approvalFor(input)).toBe("user-approval");
    await manageExternalGroupSchedule.execute(input as never, context);
    expect(dependencies.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ recurrence: input.recurrence }));
    await expect(manageExternalGroupSchedule.execute({ ...input, recurrence: { kind, interval: 0 } } as never, context))
      .rejects.toMatchObject({ code: "AGENT_EXTERNAL_SCHEDULE_INPUT_INVALID" });
  });

  it("lets semantically incomplete input through approval to the execution check", () => {
    expect(approvalFor({ action: "create" })).toBe("not-applicable");
  });

  it.each([
    [
      "schema-invalid",
      {} as never,
      "Входные данные не соответствуют схеме manage_external_group_schedule. Проверьте обязательные поля и их типы",
    ],
    [
      "semantic-invalid",
      { action: "create" } as never,
      "Для action=create обязательно поле recurrence",
    ],
  ])("rejects %s execution with an example before authorization or repository access", async (_case, input, reason) => {
    await expect(manageExternalGroupSchedule.execute(input, context)).rejects.toMatchObject({
      code: "AGENT_EXTERNAL_SCHEDULE_INPUT_INVALID",
      contract: { example: expect.any(Object), reason },
      name: "ModelFacingError",
    });
    expect(dependencies.owner).not.toHaveBeenCalled();
    expect(dependencies.create).not.toHaveBeenCalled();
    expect(dependencies.list).not.toHaveBeenCalled();
  });

  it("publishes no model-selectable familyId, groupId, or Telegram chat type", () => {
    const schema = JSON.stringify(manageExternalGroupSchedule.inputSchema);

    expect(schema).not.toContain("familyId");
    expect(schema).not.toContain("groupId");
    expect(schema).not.toContain("telegramChatType");
  });
});
