/**
 * PostgreSQL integration tests of a private conversation's timeline (#634).
 *
 * Constructs covered:
 * - A message Telegram delivers again keeps which message it answers, a missing target included.
 * - An entry is read by its number only inside its own conversation.
 * - A topic's turn sees only its topic, the common chat only itself, and the whole chat once topics are off (#644).
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { TelegramMessage } from "../runtime/telegram/inbound.js";
import { conversationRepository } from "./conversation-repository.js";
import { conversationTimelineRepository } from "./conversation-timeline-repository.js";
import { closeDatabase, database } from "./database.js";

const integrationTestsEnabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const integrationDatabaseUrl = process.env.DATABASE_URL;

// Database integration tests must never run against a non-test database.
if (integrationTestsEnabled) {
  if (!integrationDatabaseUrl) {
    throw new Error("AGENT_TEST_DATABASE_CONFIG_MISSING: Для integration-тестов не задан DATABASE_URL");
  }
  if (!new URL(integrationDatabaseUrl).pathname.slice(1).endsWith("_test")) {
    throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
  }
}

const describeWithDatabase = integrationTestsEnabled ? describe : describe.skip;

function message(chatId: string, messageId: string, text: string, replyTo?: string): TelegramMessage {
  const chat = { id: chatId, type: "private" as const };
  return {
    attachments: [], caption: "", chat, from: { firstName: "Анна", id: chatId, isBot: false }, messageId, raw: { date: 1_700_000_000 + Number(messageId), text }, text,
    ...(replyTo === undefined ? {} : { replyToMessage: { chat, messageId: replyTo } }),
  };
}

async function privateConversation(telegramId: string): Promise<string> {
  const family = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Семья') RETURNING id");
  const user = await database().query<{ id: string }>("INSERT INTO users (telegram_user_id, display_name) VALUES ($1, 'Анна') RETURNING id", [telegramId]);
  await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')", [family.rows[0]!.id, user.rows[0]!.id]);
  return (await conversationRepository.getByChatId(telegramId)).id;
}

describeWithDatabase("conversationTimelineRepository in a private chat", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE invitations, memory_items_all, telegram_group_messages, telegram_groups, family_memberships, users, families CASCADE");
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it("keeps which message a redelivered reply answers", async () => {
    const conversation = await privateConversation("5001");
    const record = (id: string, text: string, replyTo?: string) => conversationTimelineRepository.recordInbound(conversation, message("5001", id, text, replyTo));
    const target = await record("10", "купи молоко");
    const known = await record("11", "и хлеб", "10");
    const lost = await record("12", "а это?", "3");
    const plain = await record("13", "спасибо");

    expect(known).toMatchObject({ replyTargetUnavailable: false, replyToSequenceId: target.sequenceId, status: "inserted" });
    expect(lost).toMatchObject({ replyTargetUnavailable: true, replyToSequenceId: null, status: "inserted" });
    await expect(record("11", "и хлеб", "10")).resolves.toEqual({ ...known, status: "duplicate" });
    await expect(record("12", "а это?", "3")).resolves.toEqual({ ...lost, status: "duplicate" });
    await expect(record("13", "спасибо")).resolves.toEqual({ ...plain, status: "duplicate" });
  });

  it("reads an entry only inside its own conversation", async () => {
    const [own, other] = [await privateConversation("5001"), await privateConversation("5002")];
    const { sequenceId } = await conversationTimelineRepository.recordInbound(own, message("5001", "10", "купи молоко"));

    await expect(conversationTimelineRepository.findEntry({ conversationId: own, sequenceId })).resolves.toMatchObject({ contentText: "купи молоко", sequenceId });
    await expect(conversationTimelineRepository.findEntry({ conversationId: other, sequenceId })).resolves.toBeNull();
  });

  it("keeps the messages of a topic out of the common chat until topics are off", async () => {
    const conversationId = await privateConversation("5001");
    const inTopic = (id: string, text: string, thread: number): TelegramMessage => {
      const base = message("5001", id, text);
      return { ...base, messageThreadId: thread, raw: { ...base.raw, is_topic_message: true, message_thread_id: thread } };
    };
    await conversationTimelineRepository.recordInbound(conversationId, message("5001", "10", "привет"));
    await conversationTimelineRepository.recordInbound(conversationId, inTopic("11", "какую плитку взять?", 700));
    await conversationTimelineRepository.recordAgentResponse({
      applicationSessionId: null, contentText: "Матовую", conversationId, deliveredAt: new Date(), messageThreadId: "700", replyToEntryId: null, telegramMessageIds: ["12"],
    });
    await conversationTimelineRepository.recordInbound(conversationId, inTopic("13", "когда выезд?", 701));
    const seen = async (messageThreadId: string | null, wholeChat: boolean) => (await conversationTimelineRepository.listRecent({
      beforeSequence: "100", conversationId, limit: 10, place: { messageThreadId, wholeChat },
    })).map((entry) => entry.contentText);

    expect(await seen("700", false)).toEqual(["какую плитку взять?", "Матовую"]);
    expect(await seen(null, false)).toEqual(["привет"]);
    expect(await seen(null, true)).toEqual(["привет", "какую плитку взять?", "Матовую", "когда выезд?"]);
  });
});
