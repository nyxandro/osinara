/**
 * Telegram group administration model-input contract tests.
 *
 * Constructs covered:
 * - Machine-visible required action enum in an object-shaped schema.
 * - One semantic parser rejects invalid actions before HITL and execution.
 * - Known MiniMax sibling fields remain inert while unpublished fields fail closed.
 * - Mutation results expose the complete applied registration, policy, or allowlist.
 */
import type { ToolContext } from "../runtime/tool.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// Removal goes through the connection actions, which also purge the chat's raw copies (#464).
vi.mock("./group-connection/group-connection-actions.js", () => ({
  groupConnectionActions: {
    disconnect: vi.fn(),
    reconnect: vi.fn(),
    remove: vi.fn(async () => ({ ownerNotified: true, status: "removed", telegramChatId: "-1001234567890", title: "Внешняя" })),
  },
}));

const repositories = vi.hoisted(() => ({
  listStatuses: vi.fn(),
  registerGroup: vi.fn(),
  removeRegistration: vi.fn(),
  requestGroupSessionRotation: vi.fn(),
  updatePolicy: vi.fn(),
  updateSkills: vi.fn(),
}));

vi.mock("./telegram-group-administration-repository.js", () => ({
  telegramGroupAdministrationRepository: repositories,
}));

import manageTelegramGroup, { MANAGE_TELEGRAM_GROUP_CALL_EXAMPLES } from "./tools/manage_telegram_group.js";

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
const context = {
  session: { auth: { current: caller, initiator: caller }, id: "session-1", turn: { id: "turn-1", sequence: 1 } },
} as unknown as ToolContext;

function approvalFor(input: Record<string, unknown>) {
  // The runtime hands the approval policy the whole call context, the session included.
  return (manageTelegramGroup.approval as (context: never) => unknown)(
    { ...context, toolInput: input } as never,
  );
}

describe("manage_telegram_group model input", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    repositories.listStatuses.mockResolvedValue([]);
    repositories.registerGroup.mockResolvedValue({ groupId: "group-1" });
    repositories.removeRegistration.mockResolvedValue({ groupId: "group-1" });
    repositories.requestGroupSessionRotation.mockResolvedValue({
      groupId: "group-1",
      requestedCanonicalSessions: 0,
    });
    repositories.updatePolicy.mockResolvedValue({ groupId: "group-1" });
    repositories.updateSkills.mockResolvedValue({ groupId: "group-1" });
  });

  it("publishes a required finite action enum in an object schema", () => {
    const schema = z.toJSONSchema(manageTelegramGroup.inputSchema as z.ZodType) as {
      properties: Record<string, { enum?: string[] }>;
      required?: string[];
      type?: string;
    };

    expect(schema.type).toBe("object");
    expect(schema.required).toContain("action");
    expect(schema.properties.action?.enum).toEqual([
      "disconnect",
      "reconnect",
      "register",
      "remove",
      "start_new_context",
      "status",
      "update_policy",
      "update_skills",
    ]);
  });

  it.each([
    [{ action: "register", registration: { type: "external" } }, /registration\.telegramChatId/u],
    [{ action: "remove" }, /telegramChatId/u],
    [{ action: "start_new_context" }, /telegramChatId/u],
    [{ action: "update_policy", telegramChatId: "-1001" }, /messageMode/u],
    [{ action: "update_skills", telegramChatId: "-1001" }, /skillAllowlist/u],
  ])("passes an invalid action through approval and refuses it in execution with an example", async (invalid, message) => {
    // Thrown in the approval step, the refusal would end the turn instead of reaching the model.
    expect(approvalFor(invalid)).toBe("not-applicable");
    await expect(manageTelegramGroup.execute(invalid as never, context)).rejects.toMatchObject({
      contract: {
        code: "AGENT_TELEGRAM_GROUP_INPUT_INVALID",
        example: MANAGE_TELEGRAM_GROUP_CALL_EXAMPLES[invalid.action],
        reason: expect.stringMatching(message),
      },
    });
  });

  it("keeps valid status and context rotation outside HITL", () => {
    expect(approvalFor({ action: "status" })).toBe("not-applicable");
    expect(approvalFor({
      action: "start_new_context",
      telegramChatId: "-1001234567890",
    })).toBe("not-applicable");
  });

  it("ignores only published MiniMax siblings and refuses unpublished fields in execution", async () => {
    expect(approvalFor({
      action: "remove",
      messageMode: "all",
      registration: {},
      skillAllowlist: [],
      telegramChatId: "-1001234567890",
      toolAllowlist: [],
    })).toBe("user-approval");
    const unpublished = { action: "remove", telegramChat: "-1001234567890", telegramChatId: "-1001234567890" };
    expect(approvalFor(unpublished)).toBe("not-applicable");
    await expect(manageTelegramGroup.execute(unpublished as never, context)).rejects.toMatchObject({
      contract: { code: "AGENT_TELEGRAM_GROUP_INPUT_INVALID", reason: expect.stringContaining("telegramChat") },
    });
  });

  it("returns complete applied registration and replacement policies", async () => {
    await expect(manageTelegramGroup.execute({
      action: "register",
      registration: {
        messageMode: "owner_only",
        telegramChatId: "-1001234567890",
        title: "Внешняя",
        toolAllowlist: ["search_memories"],
        type: "external",
      },
    }, context)).resolves.toMatchObject({
      groupId: "group-1",
      messageMode: "owner_only",
      telegramChatId: "-1001234567890",
      title: "Внешняя",
      toolAllowlist: ["search_memories"],
      type: "external",
    });
    await expect(manageTelegramGroup.execute({
      action: "update_policy",
      messageMode: "all",
      telegramChatId: "-1001234567890",
      toolAllowlist: ["search_memories"],
    }, context)).resolves.toMatchObject({
      messageMode: "all",
      toolAllowlist: ["search_memories"],
    });
    await expect(manageTelegramGroup.execute({
      action: "update_skills",
      skillAllowlist: ["behavior-preferences"],
      telegramChatId: "-1001234567890",
    }, context)).resolves.toMatchObject({ skillAllowlist: ["behavior-preferences"] });
    await expect(manageTelegramGroup.execute({
      action: "remove",
      telegramChatId: "-1001234567890",
    }, context)).resolves.toMatchObject({ status: "removed" });
  });

  it("documents exact action payloads and leaves finite enums to the schema", () => {
    for (const fragment of [
      '{"action":"status"}',
      "other actions only flat fields",
      "never guess telegramChatId",
    ]) expect(manageTelegramGroup.description).toContain(fragment);
    // The model gets the enums from the JSON schema; repeating them in prose would cost twice.
    const schema = JSON.stringify(z.toJSONSchema(manageTelegramGroup.inputSchema as z.ZodType));
    for (const value of ["addressed_only", "owner_only", "family_private", "external"]) {
      expect(schema).toContain(value);
    }
  });
});
