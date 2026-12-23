/**
 * What the Telegram channel does with a finished answer.
 *
 * Constructs covered:
 * - A text with a reaction beside it: the text goes first, the reaction after it was delivered.
 * - The delivery is told whether strangers read the chat.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({ deliver: vi.fn(), react: vi.fn() }));

vi.mock("./agent-schedules/scheduled-session.js", () => ({
  isScheduledSession: vi.fn(() => false), scheduledDeliveryMetadata: vi.fn(() => null),
}));
vi.mock("./sessions/session-context.js", () => ({
  applicationSessionId: vi.fn(() => "app-1"), registerTelegramDeliveredMessageRoutes: vi.fn(),
}));
vi.mock("./sessions/session-repository.js", () => ({ sessionRepository: { isCurrentAgentSession: vi.fn(async () => true) } }));
vi.mock("./group-connection/group-connection-turn.js", () => ({
  disconnectedGroupApprovalRefusal: vi.fn(), isDisconnectedGroupTurn: vi.fn(async () => false), logDisconnectedGroupTurnSilenced: vi.fn(),
}));
vi.mock("./memory-usage-report.js", () => ({ recordMemoryUsageDeclaration: vi.fn() }));
vi.mock("./telegram-reply.js", () => ({ telegramTurnReplyParameters: vi.fn(() => undefined) }));
vi.mock("./telegram-answer-delivery.js", () => ({
  deliverTelegramTurnAnswer: dependencies.deliver, telegramAnswerPlan: vi.fn((input: { message: string }) => ({ message: input.message })),
}));
vi.mock("./telegram-turn-reaction.js", () => ({ setTelegramTurnReaction: dependencies.react }));

const { telegramTurnEvents } = await import("../channels/telegram.js");

async function complete(message: string, chatId: string, groupType?: string) {
  const attributes = { ...(groupType === undefined ? {} : { groupType }), telegramMessageId: "42" };
  const ctx = { session: { auth: { current: { attributes }, initiator: null }, id: "wrun_1", turn: { id: "turn_1" } } };
  const channel = { state: { chatId }, telegram: { chatId } };
  await (telegramTurnEvents as Record<string, any>)["message.completed"]({ finishReason: "stop", message, stepIndex: 0 }, channel, ctx);
}

const MIXED = "Напоминание поставила.\n\n<telegram-reaction>👌</telegram-reaction>";

describe("a finished answer in the Telegram channel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.deliver.mockResolvedValue({ messages: [], status: "delivered" });
  });

  it("delivers the text and then sets the reaction written beside it", async () => {
    await complete(MIXED, "-1009", "external");

    expect(dependencies.deliver).toHaveBeenCalledWith(expect.objectContaining({ plan: { message: "Напоминание поставила." } }));
    expect(dependencies.react).toHaveBeenCalledWith(expect.objectContaining({ besideText: true, emoji: "👌" }));
    expect(dependencies.deliver.mock.invocationCallOrder[0]!).toBeLessThan(dependencies.react.mock.invocationCallOrder[0]!);
  });

  it("sets no reaction while the text waits for a resend", async () => {
    dependencies.deliver.mockResolvedValue({ status: "offered" });
    await complete(MIXED, "101");
    expect(dependencies.react).not.toHaveBeenCalled();
  });

  it.each([
    ["an external group", "-1009", "external", true],
    ["a group of an unknown kind", "-1009", undefined, true],
    ["the family's group", "-1001", "family_private", false],
    ["a private chat", "101", undefined, false],
  ])("tells the delivery whether strangers read %s", async (_chat, chatId, groupType, openGroup) => {
    await complete("Ответ", chatId, groupType);
    expect(dependencies.deliver).toHaveBeenCalledWith(expect.objectContaining({ openGroup }));
    expect(dependencies.react).not.toHaveBeenCalled();
  });
});
