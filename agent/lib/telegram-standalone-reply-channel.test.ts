/**
 * Group final-delivery reply binding tests.
 *
 * Constructs covered:
 * - `message.completed` replies to the verified triggering member message by default.
 * - A turn of a group disconnected while it ran delivers nothing and shows no typing (#465).
 * - An answer the model marked as standalone reaches Telegram without a reply and without the
 *   directive; the delivery identity records that choice, which the outbox hashes on retry.
 * - A standalone answer still fails on a reply context that does not belong to this chat.
 * - Only the first message of a split answer would carry the reply, so a standalone split sends none.
 * - An answer may name another message of the chat to go under (#652); a wrong number keeps the
 *   ordinary reply. Links to messages go out as addresses while the journal keeps their numbers (#640).
 * - The memory usage line learns which kind of message carried it, final answer or a step.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// Group turns ask whether the owner disconnected the group (#465); here every group is connected.
vi.mock("./group-connection/group-connection-repository.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./group-connection/group-connection-repository.js")>(),
  isGroupIdDisconnected: vi.fn(async () => false),
  isTelegramGroupDisconnected: vi.fn(async () => false),
}));

const dependencies = vi.hoisted(() => ({
  deliverFinalOutput: vi.fn(),
  findMessages: vi.fn(async (_groupId: string, _numbers: readonly string[]) => new Map<string, unknown>()),
  recordAgentResponse: vi.fn(),
}));

vi.mock("./agent-schedules/scheduled-session.js", () => ({
  isScheduledSession: vi.fn(() => false),
  scheduledDeliveryMetadata: vi.fn(() => null),
}));
vi.mock("./sessions/session-context.js", () => ({
  applicationSessionId: vi.fn(() => "application-session-1"),
  registerTelegramDeliveredMessageRoutes: vi.fn(),
}));
vi.mock("./sessions/session-repository.js", () => ({
  sessionRepository: { isCurrentAgentSession: vi.fn(async () => true) },
}));
vi.mock("./memory-usage-report.js", () => ({
  recordMemoryUsageDeclaration: vi.fn(),
}));
vi.mock("./telegram-final-delivery.js", () => ({
  deliverTelegramFinalOutput: dependencies.deliverFinalOutput,
}));
vi.mock("./telegram-group-journal-repository.js", () => ({
  telegramGroupJournalRepository: { recordAgentResponse: dependencies.recordAgentResponse },
}));
vi.mock("./message-links/group-message-repository.js", () => ({
  groupMessageRepository: { find: dependencies.findMessages },
}));
vi.mock("./conversation-timeline-repository.js", () => ({
  conversationTimelineRepository: { recordAgentResponse: vi.fn() },
}));

vi.mock("./reply-buttons/reply-button-delivery.js", () => ({ reportUndeliveredReplyButtons: vi.fn(), turnReplyButtons: vi.fn(() => null) }));
const { telegramTurnEvents } = await import("../channels/telegram.js");
const { isGroupIdDisconnected } = await import("./group-connection/group-connection-repository.js");
const { recordMemoryUsageDeclaration } = await import("./memory-usage-report.js");

const context = {
  session: {
    auth: {
      current: {
        attributes: {
          groupId: "group-1",
          telegramChatId: "-100111",
          telegramChatType: "supergroup",
          telegramMessageId: "42",
          telegramReplyToMessageId: "42",
          telegramTimelineEntryId: "entry-1",
        },
        authenticator: "telegram",
      },
      initiator: null,
    },
    id: "agent-session-1",
    turn: { id: "turn-1", sequence: 1 },
  },
};

const channel = {
  state: { chatId: "-100111", chatType: "supergroup" },
  telegram: { chatId: "-100111" },
};

async function complete(message: string) {
  const handler = (telegramTurnEvents as Record<string, any>)["message.completed"];
  await handler({ finishReason: "stop", message }, channel, context);
  return dependencies.deliverFinalOutput.mock.calls[0]?.[0];
}

describe("group final-delivery reply binding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.deliverFinalOutput.mockResolvedValue([{ messageId: "501" }]);
  });

  it("replies to the triggering member message by default", async () => {
    const delivery = await complete("Код домофона 4271.");

    expect(delivery.deliveryIdentity.replyParameters).toEqual({
      allow_sending_without_reply: true,
      message_id: 42,
    });
    expect(delivery.answer.markdown).toBe("Код домофона 4271.");
  });

  it("sends an answer marked as standalone without a reply and without the directive", async () => {
    const delivery = await complete("[[no-reply]]\nСоседи, домофон снова не открывает дверь.");

    expect(delivery.deliveryIdentity.replyParameters).toBeNull();
    expect(delivery.answer.markdown).toBe("Соседи, домофон снова не открывает дверь.");
    expect(dependencies.recordAgentResponse).toHaveBeenCalledWith(expect.objectContaining({
      contentText: "Соседи, домофон снова не открывает дверь.",
    }));
  });

  const video = {
    actorKind: "user", contentText: "ролик", entryId: "entry-video", messageThreadId: null, senderDisplayName: "Филипп",
    senderUsername: "filnickname", sentAt: "2026-12-24T18:29:34.000Z", telegramMessageIds: ["7877"],
  };

  it("places the answer under the message the model named and journals that link", async () => {
    dependencies.findMessages.mockResolvedValue(new Map([["4415", video]]));

    const delivery = await complete("[[reply:#4415]]\n@anna, вот здесь он это и писал.");

    expect(delivery.deliveryIdentity.replyParameters).toEqual({ allow_sending_without_reply: true, message_id: 7877 });
    expect(delivery.answer.markdown).toBe("@anna, вот здесь он это и писал.");
    expect(dependencies.recordAgentResponse).toHaveBeenCalledWith(expect.objectContaining({ replyToEntryId: "entry-video" }));
  });

  it("keeps the ordinary reply when the named message is not in this group", async () => {
    dependencies.findMessages.mockResolvedValue(new Map());

    const delivery = await complete("[[reply:#9999]]\nДа.");

    expect(delivery.deliveryIdentity.replyParameters).toMatchObject({ message_id: 42 });
    expect(dependencies.recordAgentResponse).toHaveBeenCalledWith(expect.objectContaining({ replyToEntryId: "entry-1" }));
  });

  it("sends message links as addresses and journals their numbers", async () => {
    dependencies.findMessages.mockResolvedValue(new Map([["4415", video]]));

    const delivery = await complete("[Филипп кидал его](#4415) 24 декабря.");

    // The chat of this fixture is an ordinary group: it has no message addresses, so the words stay.
    expect(delivery.answer.markdown).toBe("Филипп кидал его 24 декабря.");
    expect(dependencies.recordAgentResponse).toHaveBeenCalledWith(expect.objectContaining({
      contentText: "[Филипп кидал его](#4415) 24 декабря.",
    }));
  });

  it("sends the address of the message in a supergroup", async () => {
    dependencies.findMessages.mockResolvedValue(new Map([["4415", video]]));
    const chatId = "-1003141219398";
    const attributes = { ...context.session.auth.current.attributes, telegramChatId: chatId };
    const session = { ...context.session, auth: { ...context.session.auth, current: { ...context.session.auth.current, attributes } } };

    await (telegramTurnEvents as Record<string, any>)["message.completed"](
      { finishReason: "stop", message: "[Филипп кидал его](#4415)" },
      { state: { chatId, chatType: "supergroup" }, telegram: { chatId } },
      { session },
    );

    expect(dependencies.deliverFinalOutput.mock.calls[0]?.[0].answer.markdown).toBe("[Филипп кидал его](https://t.me/c/3141219398/7877)");
  });

  it("keeps the reply-context integrity check for a standalone answer", async () => {
    const handler = (telegramTurnEvents as Record<string, any>)["message.completed"];
    const foreignChannel = { ...channel, state: { chatId: "-100999", chatType: "supergroup" } };

    await expect(handler(
      { finishReason: "stop", message: "[[no-reply]]\nОбъявление" },
      foreignChannel,
      context,
    )).rejects.toMatchObject({ code: "AGENT_TELEGRAM_REPLY_CONTEXT_INVALID" });
    expect(dependencies.deliverFinalOutput).not.toHaveBeenCalled();
  });

  it("tells the memory usage line that the message was the final answer", async () => {
    await complete("Код домофона 4271.\n[память: нет]");

    expect(recordMemoryUsageDeclaration).toHaveBeenCalledWith(expect.objectContaining({
      declaration: { answer: "Код домофона 4271.", declared: true, memoryRefs: [] },
      finishReason: "stop",
      turnId: "turn-1",
    }));
  });

  it("sends none of the parts of a standalone split answer as a reply", async () => {
    const delivery = await complete("[[no-reply]]\nОбъявление\n[[split]]\nи ещё");

    expect(delivery.deliveryIdentity.replyParameters).toBeNull();
    expect(delivery.answer.markdown).toBe("Объявление\n[[split]]\nи ещё");
  });

  it("delivers nothing and shows no typing for a group disconnected while the turn ran", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(isGroupIdDisconnected).mockResolvedValue(true);
    const startTyping = vi.fn();

    expect(await complete("Код домофона 4271.")).toBeUndefined();
    await (telegramTurnEvents as Record<string, any>)["actions.requested"]({}, { ...channel, telegram: { ...channel.telegram, startTyping } }, context);

    expect(dependencies.recordAgentResponse).not.toHaveBeenCalled();
    expect(startTyping).not.toHaveBeenCalled();
    expect(info.mock.calls.map(([line]) => String(line)).some((line) => line.includes("AGENT_GROUP_DISCONNECTED_TURN_SILENCED"))).toBe(true);
    vi.mocked(isGroupIdDisconnected).mockResolvedValue(false);
    info.mockRestore();
  });
});

