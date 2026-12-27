/**
 * Telegram group journal topic-isolation regressions.
 *
 * Constructs covered:
 * - Ordinary supergroup reply threads share the main group journal.
 * - Verified forum topics retain isolated journal reads.
 * - Runtime delivery routing keeps the original Telegram thread in both cases.
 * - A topic of a private chat is a conversation of its own: session, history and rights carry its number (#644).
 */
import type { TelegramMessage } from "../runtime/telegram/inbound.js";
import { describe, expect, it } from "vitest";

import {
  BOT_USERNAME,
  groupMessage,
  privateMessage,
  repositories,
  telegramContext,
} from "./telegram-on-message.test-fixtures.js";
import { createTelegramMessageHandler } from "./telegram-on-message.js";

function registeredRepositories() {
  const repository = repositories();
  repository.telegram.findGroup.mockResolvedValue({
    familyId: "family-1",
    groupId: "group-1",
    messageMode: "all",
    skillAllowlist: [],
    telegramChatId: "group-101",
    toolAllowlist: [],
    type: "family_private",
  });
  repository.telegram.findIdentity.mockResolvedValue({
    familyId: "family-1",
    role: "owner",
    userId: "user-1",
  });
  return repository;
}

function addressedThreadMessage(isTopicMessage?: boolean): TelegramMessage {
  const base = groupMessage(`@${BOT_USERNAME} что было перед этим?`);
  return {
    ...base,
    chat: { ...base.chat, type: "supergroup" },
    messageId: "317",
    messageThreadId: 310,
    raw: {
      ...base.raw,
      ...(isTopicMessage === undefined ? {} : { is_topic_message: isTopicMessage }),
    },
  };
}

describe("Telegram group journal topic isolation", () => {
  it("accepts a reply to any agent chunk through the trusted timeline alias", async () => {
    const repository = registeredRepositories();
    repository.journal.record.mockResolvedValue({
      entryId: "00000000-0000-4000-8000-000000000020",
      replyToAgent: true,
      sequenceId: "20",
      status: "inserted",
    });
    const base = groupMessage("продолжи");
    const message: TelegramMessage = {
      ...base,
      replyToMessage: {
        chat: base.chat,
        from: { id: "bot", isBot: true },
        messageId: "19",
      },
    };

    const result = await createTelegramMessageHandler(repository)(telegramContext().context, message);

    expect(repository.session.hasRoute).toHaveBeenCalled();
    expect(result?.auth).not.toBeNull();
  });

  it("reads the main journal for an ordinary reply thread without changing delivery routing", async () => {
    const repository = registeredRepositories();
    const handler = createTelegramMessageHandler(repository);

    const result = await handler(telegramContext().context, addressedThreadMessage());

    expect(repository.groupContext.prepare).toHaveBeenCalledWith(expect.objectContaining({
      messageThreadId: null,
    }));
    expect(repository.session.prepareTurn).toHaveBeenCalledWith(expect.objectContaining({
      baseContinuationToken: "osinara:group:group-1:main",
      telegramForumTopicId: null,
    }));
    expect(result?.auth?.attributes).toMatchObject({ telegramMessageThreadId: "310" });
  });

  it("reads only the verified forum topic while preserving its delivery route", async () => {
    const repository = registeredRepositories();
    const handler = createTelegramMessageHandler(repository);

    const result = await handler(telegramContext().context, addressedThreadMessage(true));

    expect(repository.groupContext.prepare).toHaveBeenCalledWith(expect.objectContaining({
      messageThreadId: "310",
    }));
    expect(repository.session.prepareTurn).toHaveBeenCalledWith(expect.objectContaining({
      baseContinuationToken: "osinara:group:group-1:topic:310",
      telegramForumTopicId: 310,
    }));
    expect(result?.auth?.attributes).toMatchObject({ telegramMessageThreadId: "310" });
  });
});

describe("a topic of a private chat (#644)", () => {
  it("opens the topic's own conversation and tells the model where it is", async () => {
    const repository = registeredRepositories();
    repository.privateTopics.findByThread.mockResolvedValue({ brief: "Плитка выбрана", createdAt: new Date(0), id: "topic-1", messageThreadId: "700", title: "Ремонт" });
    const base = privateMessage("когда приедет мастер?");

    const result = await createTelegramMessageHandler(repository)(telegramContext().context, { ...base, messageThreadId: 700, raw: { ...base.raw, is_topic_message: true, message_thread_id: 700 } });

    expect(repository.session.prepareTurn).toHaveBeenCalledWith(expect.objectContaining({ baseContinuationToken: "telegram-101:700:", scope: "personal", telegramForumTopicId: 700 }));
    expect(repository.groupContext.prepare).toHaveBeenCalledWith(expect.objectContaining({ messageThreadId: "700", wholeChat: false }));
    expect(repository.proactiveDeliveries.listPendingContext).toHaveBeenCalledWith(expect.objectContaining({ messageThreadId: "700", wholeChat: false }));
    expect(result?.auth?.attributes).toMatchObject({ telegramForumTopicId: "700", telegramMessageThreadId: "700" });
    expect(result?.context?.join("\n")).toContain('"title":"Ремонт","brief":"Плитка выбрана"');
  });
});
