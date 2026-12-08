/**
 * Telegram group status tool tests.
 *
 * Constructs covered:
 * - `manage_telegram_group.status` reads every family registration without HITL.
 * - Destructive/policy actions retain approval while context rotation remains non-destructive.
 * - External status distinguishes configured grants from always-available workspace tools.
 * - Private-mode guidance requires reading status before an uncertain policy replacement.
 * - Status lists the groups the bot was added to that wait to be connected, with Telegram's id and title.
 */
import type { ToolContext } from "../runtime/tool.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { listStatuses, listWaiting } = vi.hoisted(() => ({ listStatuses: vi.fn(), listWaiting: vi.fn() }));

vi.mock("./group-connection/group-candidates.js", () => ({ groupCandidateRepository: { listWaiting } }));

vi.mock("./telegram-group-administration-repository.js", () => ({
  telegramGroupAdministrationRepository: {
    listStatuses,
    registerGroup: vi.fn(),
    removeRegistration: vi.fn(),
    updatePolicy: vi.fn(),
  },
}));

vi.mock("./family-skills/family-skill-repository.js", () => ({
  familySkillRepository: { grantableSkills: vi.fn().mockResolvedValue(new Map()) },
}));

import manageTelegramGroup from "./tools/manage_telegram_group.js";
import { serviceSkillsFor } from "./family-skills/service-skills.js";
import { modeInstructions } from "./prompt/mode-instructions.js";
import { GROUP_SAFE_SKILL_NAMES, skillNeedsConnection } from "./group-skills/group-skill-catalog.js";
import { MODEL_VISION_AVAILABLE } from "./model-vision-availability.js";

// What every external group sees without a grant; images follow the active model.
const CONTENT_TOOLS = MODEL_VISION_AVAILABLE ? ["import_telegram_attachment", "inspect_workspace_image"] : ["import_telegram_attachment"];

function context(): ToolContext {
  const caller = {
    attributes: {
      familyId: "family-1",
      memoryScopes: ["personal", "family"],
      role: "owner",
      telegramChatId: "101",
      telegramChatType: "private",
    },
    authenticator: "telegram",
    principalId: "owner-1",
    principalType: "user" as const,
  };
  return {
    session: {
      auth: { current: caller, initiator: caller },
      id: "session-1",
      turn: { id: "turn-1", sequence: 1 },
    },
  } as unknown as ToolContext;
}

function approvalFor(input: Record<string, unknown>) {
  const approval = (manageTelegramGroup as unknown as {
    approval: (context: { toolInput: Record<string, unknown> }) => unknown;
  }).approval;
  // The runtime hands the approval policy the whole call context, the session included.
  return approval({ ...context(), toolInput: input });
}

describe("manage_telegram_group.status", () => {
  beforeEach(() => {
    listWaiting.mockReset();
    listWaiting.mockResolvedValue([]);
    listStatuses.mockReset();
    listStatuses.mockResolvedValue([
      {
        messageMode: "owner_only",
        skillAllowlist: ["behavior-preferences"],
        telegramChatId: "-1002",
        title: "Внешняя",
        toolAllowlist: ["search_memories"],
        type: "external",
      },
      {
        messageMode: "all",
        skillAllowlist: [],
        telegramChatId: "-1001",
        title: "Семья",
        toolAllowlist: [],
        type: "family_private",
      },
    ]);
  });

  it("returns every configured policy in one read-only result", async () => {
    await expect(manageTelegramGroup.execute({ action: "status" }, context())).resolves.toEqual({
      availableSafeSkills: [...GROUP_SAFE_SKILL_NAMES],
      skillRequirements: expect.objectContaining({
        "agent-browser": { tools: ["bash"] },
        "behavior-preferences": { tools: [] },
        // An installed connector's skill needs its connection, which an external group cannot have.
        ...Object.fromEntries(GROUP_SAFE_SKILL_NAMES.filter(skillNeedsConnection)
          .map((name) => [name, { tools: [], connectionRequired: true, externalConnectionAvailable: false }])),
      }),
      groups: [
        expect.objectContaining({
          builtInWorkspaceTools: ["glob", "grep", "read_file", "write_file"],
          alwaysAvailableTools: ["glob", "grep", "read_file", "write_file", "web_search", "web_fetch", "get_current_time", "todo", ...CONTENT_TOOLS, "agent"],
          effectiveConfiguredTools: ["glob", "grep", "read_file", "write_file", "web_search", "web_fetch", "get_current_time", "todo", ...CONTENT_TOOLS, "agent", "search_memories"],
          effectiveSkills: ["behavior-preferences"],
          policySummary: "Базовые workspace tools плюс полный настроенный allowlist внешней группы.",
          toolAccessMode: "external_allowlist",
          toolAllowlist: ["search_memories"],
          startNewContextInput: {
            action: "start_new_context",
            telegramChatId: "-1002",
          },
        }),
        expect.objectContaining({
          builtInWorkspaceTools: [],
          effectiveSkills: [...GROUP_SAFE_SKILL_NAMES],
          policySummary: "Инструменты назначаются семейным режимом; отдельный allowlist не настраивается.",
          toolAccessMode: "family_policy",
          toolAllowlist: [],
          startNewContextInput: {
            action: "start_new_context",
            telegramChatId: "-1001",
          },
        }),
      ],
      total: 2,
      waitingGroups: [],
    });
    expect(listStatuses).toHaveBeenCalledWith({ familyId: "family-1", requestedBy: "owner-1" });
  });

  it("lists the groups that wait to be connected, as Telegram named them", async () => {
    const addedAt = new Date("2026-12-08T13:00:00Z");
    listWaiting.mockResolvedValue([{ addedAt, addedBy: "Мария", telegramChatId: "-1005", telegramChatType: "supergroup", title: "Новая" }]);

    const status = await manageTelegramGroup.execute({ action: "status" }, context()) as { waitingGroups: unknown };

    expect(status.waitingGroups).toEqual([{ addedAt, addedBy: "Мария", telegramChatId: "-1005", telegramChatType: "supergroup", title: "Новая" }]);
    expect(listWaiting).toHaveBeenCalledWith("family-1");
  });

  it("ignores known fields that MiniMax materializes for another action", async () => {
    await expect(manageTelegramGroup.execute({
      action: "status",
      messageMode: "all",
      registration: {
        messageMode: "addressed_only",
        telegramChatId: "-1009999999999",
        title: "Не используется",
        toolAllowlist: [],
        type: "external",
      },
      telegramChatId: "-1009999999999",
      toolAllowlist: ["search_memories"],
    }, context())).resolves.toMatchObject({ total: 2 });
    expect(listStatuses).toHaveBeenCalledTimes(1);
  });

  it("still rejects fields outside the published shared schema", async () => {
    await expect(manageTelegramGroup.execute({
      action: "status",
      telegramChat: "-1001",
    } as never, context())).rejects.toThrowError(
      /AGENT_TELEGRAM_GROUP_INPUT_INVALID.*telegramChat.*telegramChatId/u,
    );
    expect(listStatuses).not.toHaveBeenCalled();
  });

  it("skips HITL only for read-only status, context rotation and the skill list", () => {
    expect(approvalFor({ action: "status" })).toBe("not-applicable");
    expect(approvalFor({ action: "start_new_context", telegramChatId: "-1001" })).toBe("not-applicable");
    expect(approvalFor({
      action: "update_policy",
      messageMode: "all",
      telegramChatId: "-1001",
      toolAllowlist: [],
    })).toBe("user-approval");
    expect(approvalFor({
      action: "update_skills",
      skillAllowlist: [],
      telegramChatId: "-1001",
    })).toBe("not-applicable");
    expect(approvalFor({ action: "remove", telegramChatId: "-1001" })).toBe("user-approval");
    expect(approvalFor({ action: "disconnect", telegramChatId: "-1001" })).toBe("user-approval");
    expect(approvalFor({ action: "reconnect", telegramChatId: "-1001" })).toBe("user-approval");
    expect(approvalFor({
      action: "register",
      registration: {
        messageMode: "all",
        telegramChatId: "-1001",
        title: "Семья",
        type: "family_private",
      },
    })).toBe("user-approval");
  });

  it("requires status before replacing an unknown current policy", () => {
    const instructions = modeInstructions({ environment: "private", owner: true });
    const procedure = serviceSkillsFor("private", new Set(["owner_settings"]))["group-admin"]!.markdown;

    // The groups are a section of the owner's settings door (#459).
    expect(instructions).toContain("`{\"section\":\"groups\",\"call\":{\"action\":\"status\"}}`");
    expect(instructions).toContain("the `/status` command");
    expect(instructions).toContain("in one message");
    expect(procedure).toContain("Before any other group action, call status");
    expect(procedure).toContain("carry all other current permissions over unchanged");
  });
});
