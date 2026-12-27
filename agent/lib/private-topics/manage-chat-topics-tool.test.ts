/**
 * The tool for topics of a private chat (#644).
 *
 * Constructs covered:
 * - Only a person's own turn in their own chat may use it; a wake-up is refused.
 * - A deletion is confirmed with a card, and only for a topic whose number and title belong together.
 * - Off tells the truth about the tabs somebody else's topics keep on the screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ToolContext } from "../../runtime/tool.js";
import { createManageChatTopicsTool } from "../tools/manage_chat_topics.js";

const TOPIC = { brief: null, createdAt: new Date(0), id: "00000000-0000-4000-8000-000000000001", messageThreadId: "700", title: "Ремонт" };
const SCHEDULE = "00000000-0000-4000-8000-000000000002";
const CHAT = { familyId: "family-1", telegramChatId: "101", userId: "user-1" };

function context(attributes: Record<string, string> = {}): ToolContext {
  const current = {
    attributes: { familyId: "family-1", role: "member", telegramChatId: "101", telegramChatType: "private", telegramUserId: "101", ...attributes },
    authenticator: "telegram", principalId: "user-1", principalType: "user",
  };
  return { callId: "call-1", session: { auth: { current, initiator: null }, id: "session-1", turn: { id: "turn-1", sequence: 1 } } } as unknown as ToolContext;
}

function service() {
  return {
    create: vi.fn(async () => ({ created: true, topic: TOPIC })),
    delete: vi.fn(async () => ({ title: "Ремонт" })),
    overview: vi.fn(async () => ({ enabled: true, schedules: [{ id: SCHEDULE, kind: "scenario" as const, status: "active", title: "Сводка", topicId: null }], topics: [TOPIC] })),
    place: vi.fn(async () => [{ id: SCHEDULE, kind: "scenario" as const, status: "active", title: "Сводка", topicId: TOPIC.id }]),
    rename: vi.fn(async () => TOPIC),
    turnOff: vi.fn(async () => ({ tabsStay: false })),
    turnOn: vi.fn(async () => undefined),
  };
}

const execute = async (double: ReturnType<typeof service>, input: unknown, ctx = context()) => await createManageChatTopicsTool(double).execute(input as never, ctx) as Record<string, unknown>;

describe("manage_chat_topics", () => {
  beforeEach(() => vi.stubEnv("TELEGRAM_BOT_USERNAME", "osinara_bot"));
  afterEach(() => vi.unstubAllEnvs());

  it("makes a topic in the caller's own chat and gives its link", async () => {
    const double = service();
    expect(await execute(double, { action: "create", title: " Ремонт ", brief: "Плитка выбрана" })).toMatchObject({ created: true, link: "https://t.me/osinara_bot/700", title: "Ремонт" });
    expect(double.create).toHaveBeenCalledWith(CHAT, { brief: "Плитка выбрана", title: "Ремонт" });
  });

  it("deletes the topic by the title the person confirmed", async () => {
    const double = service();
    await execute(double, { action: "delete", title: "Ремонт", topicId: TOPIC.id });
    expect(double.delete).toHaveBeenCalledWith(CHAT, TOPIC.id, "Ремонт");
  });

  it("shows where every scenario writes", async () => {
    expect(await execute(service(), { action: "list" })).toMatchObject({ enabled: true, schedules: [{ id: SCHEDULE, place: "common" }], topics: [{ topicId: TOPIC.id }] });
  });

  it("moves scenarios to a topic and back to the common chat", async () => {
    const double = service();
    await execute(double, { action: "place", scheduleIds: [SCHEDULE], to: TOPIC.id });
    await execute(double, { action: "place", scheduleIds: [SCHEDULE], to: "common" });
    expect(double.place.mock.calls).toEqual([[CHAT, [SCHEDULE], TOPIC.id], [CHAT, [SCHEDULE], null]]);
  });

  it.each([[false, "Вкладки пропали"], [true, "останутся видны"]])("tells the truth about the tabs after off (somebody else needs them: %s)", async (tabsStay, words) => {
    const double = service();
    double.turnOff.mockResolvedValue({ tabsStay });
    expect(String((await execute(double, { action: "off" })).nextStep)).toContain(words);
  });

  it.each([
    ["a wake-up", context({ conversationScheduleId: "schedule-1", conversationScheduleRunId: "run-1" }), "AGENT_CHAT_TOPICS_NEED_PERSON"],
    ["a group", context({ groupType: "family_private", telegramChatId: "-1001", telegramChatType: "supergroup" }), "AGENT_PRIVATE_CHAT_REQUIRED"],
  ])("refuses in %s", async (_name, ctx, code) => {
    const double = service();
    await expect(execute(double, { action: "off" }, ctx)).rejects.toMatchObject({ code });
    expect(double.turnOff).not.toHaveBeenCalled();
  });

  it.each([[{ action: "create" }], [{ action: "create", title: "две\nстроки" }], [{ action: "place", scheduleIds: [], to: "common" }], [{ action: "delete", topicId: "700", title: "Ремонт" }], [{ action: "on", title: "x" }]])("refuses the input %j", async (input) => {
    await expect(execute(service(), input)).rejects.toMatchObject({ contract: { code: "AGENT_CHAT_TOPICS_INPUT_INVALID", sideEffectStatus: "not_started" } });
  });

  it("confirms only a deletion, and only of a topic with this very title", async () => {
    const tool = createManageChatTopicsTool(service());
    const asked = async (toolInput: unknown) => await tool.approval!({ session: context().session, toolInput } as never);
    expect(await asked({ action: "off" })).toBe("not-applicable");
    expect(await asked({ action: "delete", title: "Ремонт", topicId: TOPIC.id })).toBe("user-approval");
    expect(await asked({ action: "delete", title: "Сводки", topicId: TOPIC.id })).toMatchObject({ type: "denied" });
    const wakeup = context({ conversationScheduleId: "schedule-1", conversationScheduleRunId: "run-1" });
    expect(await tool.approval!({ session: wakeup.session, toolInput: { action: "delete", title: "Ремонт", topicId: TOPIC.id } } as never)).toBe("not-applicable");
  });
});
