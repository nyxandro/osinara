/**
 * The agent's own messages of a chat, on a real database (#641).
 *
 * Constructs covered:
 * - A message is found by number only in its own conversation, as the last one of the topic, or as the
 *   one the current message answers, a scenario's private message included.
 * - A corrected text is what the history holds and finds; a deleted message keeps its place without its
 *   words and is never found, linked or taken for the last one again.
 * - The recent ones are the agent's own of this conversation that Telegram still lets it delete, the newest first.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { conversationTimelineRepository } from "../conversation-timeline-repository.js";
import { closeDatabase, database } from "../database.js";
import { groupMessageRepository } from "../message-links/group-message-repository.js";
import { telegramGroupJournalRepository as journal } from "../telegram-group-journal-repository.js";
import { DELETED_OWN_MESSAGE_TEXT, ownMessageRepository, type OwnMessageChoice } from "./own-message-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL ?? "").pathname.endsWith("_test")) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
}

let familyId = "";
let userId = "";

async function createGroup(telegramChatId: string) {
  const groupId = (await database().query<{ id: string }>(
    "INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode) VALUES ($1, $2, 'Г', 'external', 'all') RETURNING id",
    [familyId, telegramChatId],
  )).rows[0]!.id;
  const conversationId = (await database().query<{ id: string }>(
    "SELECT id FROM application_conversations WHERE telegram_group_id = $1", [groupId],
  )).rows[0]!.id;
  return { conversationId, groupId, telegramChatId };
}

let nextId = 100;
async function asked(chat: { conversationId: string; groupId: string | null }, input: { replyToEntry?: string; replyToMessage?: number; sequence: number; text: string }) {
  return (await database().query<{ id: string }>(
    `INSERT INTO telegram_group_messages (conversation_id, group_id, telegram_message_id, sequence_id, actor_kind, actor_id, telegram_user_id,
       sender_display_name, sender_is_bot, message_kind, content_text, sent_at, reply_to_message_id, reply_to_entry_id)
     VALUES ($1, $2, $3, $4, 'user', 'telegram:202', '202', 'Филипп', false, 'text', $5, now(), $6, $7) RETURNING id`,
    [chat.conversationId, chat.groupId, nextId += 1, input.sequence, input.text, input.replyToMessage ?? null, input.replyToEntry ?? null],
  )).rows[0]!.id;
}

const answered = async (groupId: string, contentText: string, replyToEntryId: string | null, telegramMessageIds: string[]) =>
  await journal.recordAgentResponse({
    applicationSessionId: null, contentText, deliveredAt: new Date(), groupId, messageThreadId: null, replyToEntryId, telegramMessageIds,
  });

(enabled ? describe : describe.skip)("own messages", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE telegram_group_messages, telegram_groups, users, families CASCADE");
    familyId = (await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Свои') RETURNING id")).rows[0]!.id;
    userId = (await database().query<{ id: string }>("INSERT INTO users (telegram_user_id, display_name) VALUES ('101', 'Анна') RETURNING id")).rows[0]!.id;
    await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')", [familyId, userId]);
  });

  afterAll(closeDatabase);

  it("finds a message by number, as the last one and as the one being answered", async () => {
    const group = await createGroup("-1001");
    const other = await createGroup("-1002");
    const question = await asked(group, { sequence: 1, text: "когда стрим?" });
    const answer = await answered(group.groupId, "5 января", question, ["9001", "9002"]);
    const announcement = await answered(group.groupId, "всем привет", null, ["9003"]);
    const reply = await asked(group, { replyToEntry: answer.entryId, sequence: 50, text: "а не 6?" });
    const find = async (which: OwnMessageChoice, conversationId = group.conversationId) => await ownMessageRepository.find({
      conversationId, currentEntryId: reply, forumTopicId: null, telegramChatId: "-1001", which,
    });

    expect(await find({ kind: "number", number: answer.sequenceId })).toMatchObject({
      addresseeTelegramUserId: "202", contentText: "5 января", number: answer.sequenceId, own: true, telegramMessageIds: ["9001", "9002"],
    });
    expect(await find({ kind: "last" })).toMatchObject({ addresseeTelegramUserId: null, number: announcement.sequenceId });
    expect(await find({ kind: "replied" })).toMatchObject({ number: answer.sequenceId });
    expect(await find({ kind: "number", number: "1" })).toMatchObject({ own: false });
    expect(await find({ kind: "number", number: answer.sequenceId }, other.conversationId)).toBeNull();
  });

  it("takes for the last one what the server itself has written into a group, which its journal does not hold", async () => {
    const group = await createGroup("-1001");
    await answered(group.groupId, "список покупок", null, ["9001"]);
    const notice = async (messageId: number, topic: number | null, text: string) => await database().query(
      `INSERT INTO proactive_deliveries (family_id, group_id, scope, source_kind, source_id, content_text, scheduled_for, delivered_at, telegram_chat_id, telegram_message_id, message_thread_id)
       VALUES ($1, $2, 'family', 'schedule_idle_notice', gen_random_uuid(), $5, now(), now() + interval '1 minute', '-1001', $3, $4)`,
      [familyId, group.groupId, messageId, topic, text],
    );
    const last = async (forumTopicId: string | null) => await ownMessageRepository.find({
      conversationId: group.conversationId, currentEntryId: null, forumTopicId, telegramChatId: "-1001", which: { kind: "last" },
    });

    await notice(9002, 7, "Другая тема");
    expect(await last(null)).toMatchObject({ contentText: "список покупок" });
    await notice(9003, null, "Следить дальше?");
    expect(await last(null)).toMatchObject({ contentText: "Следить дальше?", telegramMessageIds: ["9003"] });
    expect(await last("7")).toMatchObject({ contentText: "Другая тема" });
  });

  it("puts a corrected text into the history and its search", async () => {
    const group = await createGroup("-1001");
    const answer = await answered(group.groupId, "Стрим пятого", null, ["9001"]);

    // A scenario's message of a group is also kept among the proactive deliveries, which the agent reads elsewhere.
    await database().query(
      `INSERT INTO proactive_deliveries (family_id, group_id, scope, source_kind, source_id, content_text, scheduled_for, delivered_at, telegram_chat_id, telegram_message_id)
       VALUES ($1, $2, 'group', 'agent_schedule', gen_random_uuid(), 'Стрим пятого', now(), now(), '-1001', 9001)`,
      [familyId, group.groupId],
    );
    const found = await ownMessageRepository.find({
      conversationId: group.conversationId, currentEntryId: null, forumTopicId: null, telegramChatId: "-1001", which: { kind: "number", number: answer.sequenceId },
    });
    await ownMessageRepository.recordEdit(found!, "-1001", "Стрим шестого");
    expect((await database().query("SELECT content_text FROM proactive_deliveries")).rows).toEqual([{ content_text: "Стрим шестого" }]);

    const search = async (query: string) => (await journal.search({
      allTopics: true, anchorEntryId: null, beforeSequence: null, groupId: group.groupId, limit: 5, messageThreadId: null, query,
    })).total;
    expect([await search("пятого"), await search("шестого")]).toEqual([0, 1]);
  });

  it("leaves a deleted message without words, links and a turn as the last one", async () => {
    const group = await createGroup("-1001");
    const first = await answered(group.groupId, "первое", null, ["9001"]);
    const second = await answered(group.groupId, "лишнее", null, ["9002", "9003"]);

    const find = async (which: OwnMessageChoice) => await ownMessageRepository.find({
      conversationId: group.conversationId, currentEntryId: null, forumTopicId: null, telegramChatId: "-1001", which,
    });
    await ownMessageRepository.recordDeletion((await find({ kind: "last" }))!, "-1001");
    expect(await find({ kind: "last" })).toMatchObject({ number: first.sequenceId });
    expect(await find({ kind: "number", number: second.sequenceId })).toBeNull();
    expect((await groupMessageRepository.find(group.groupId, [second.sequenceId])).size).toBe(0);
    const { entries } = await journal.search({
      allTopics: true, anchorEntryId: null, beforeSequence: null, groupId: group.groupId, limit: 5, messageThreadId: null,
    });
    expect(entries.map((entry) => entry.contentText)).toEqual(["первое", DELETED_OWN_MESSAGE_TEXT]);
  });

  it("lists its own messages of the chat that can still be deleted, the newest first", async () => {
    const group = await createGroup("-1001");
    const other = await createGroup("-1002");
    const old = await answered(group.groupId, "позавчерашнее", null, ["9001"]);
    await database().query("UPDATE telegram_group_messages SET sent_at = now() - interval '49 hours' WHERE id = $1", [old.entryId]);
    const first = await answered(group.groupId, "первое", null, ["9002"]);
    const gone = await answered(group.groupId, "лишнее", null, ["9003"]);
    const second = await answered(group.groupId, "второе", null, ["9004", "9005"]);
    const question = await asked(group, { sequence: 70, text: "вопрос" });
    const third = await answered(group.groupId, "третье", question, ["9007"]);
    await answered(other.groupId, "чужой чат", null, ["9006"]);
    const found = await ownMessageRepository.find({
      conversationId: group.conversationId, currentEntryId: null, forumTopicId: null, telegramChatId: "-1001", which: { kind: "number", number: gone.sequenceId },
    });
    await ownMessageRepository.recordDeletion(found!, "-1001");

    expect(await ownMessageRepository.recent(group.conversationId)).toEqual([
      { addresseeTelegramUserId: "202", contentText: "третье", number: third.sequenceId },
      { addresseeTelegramUserId: null, contentText: "второе", number: second.sequenceId },
      { addresseeTelegramUserId: null, contentText: "первое", number: first.sequenceId },
    ]);
  });

  it("takes a scenario's or a reminder's private message for the last one when it came after the answer", async () => {
    const conversationId = (await database().query<{ id: string }>(
      "SELECT id FROM application_conversations WHERE owner_user_id = $1", [userId],
    )).rows[0]!.id;
    await database().query(
      `INSERT INTO proactive_deliveries (family_id, owner_user_id, scope, source_kind, source_id, content_text, scheduled_for, delivered_at, telegram_chat_id, telegram_message_id)
       VALUES ($1, $2, 'personal', 'agent_schedule', gen_random_uuid(), 'Дайджест', now(), now(), '101', 700)`,
      [familyId, userId],
    );
    const reply = await asked({ conversationId, groupId: null }, { replyToMessage: 700, sequence: 1, text: "удали это" });
    const find = async (telegramChatId: string, which: OwnMessageChoice = { kind: "replied" }) => await ownMessageRepository.find({
      conversationId, currentEntryId: reply, forumTopicId: null, telegramChatId, which,
    });
    const answer = async (at: string, id: string) => await conversationTimelineRepository.recordAgentResponse({
      applicationSessionId: null, contentText: `ответ ${id}`, conversationId, deliveredAt: new Date(at), messageThreadId: null, replyToEntryId: null, telegramMessageIds: [id],
    });
    await answer("2026-01-01T00:00:00Z", "601");
    expect(await find("101", { kind: "last" })).toMatchObject({ contentText: "Дайджест" });
    await answer("2099-01-01T00:00:00Z", "801");
    expect(await find("101", { kind: "last" })).toMatchObject({ contentText: "ответ 801" });

    const digest = await find("101");
    expect(digest).toMatchObject({ contentText: "Дайджест", own: true, record: { kind: "proactive" }, telegramMessageIds: ["700"] });
    expect(await find("999")).toBeNull();
    await ownMessageRepository.recordDeletion(digest!, "101");
    expect(await find("101")).toBeNull();
  });
});
