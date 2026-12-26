/**
 * What a group's history answers beyond a page of messages (#640), on a real database.
 *
 * Constructs covered:
 * - `searchGroupHistory`: `total` counts every match whatever the page shows; `threadOf` keeps only
 *   the discussion that grew from one message and names where it began.
 * - `listGroupHistoryTopics`: the most answered discussions of a period and its messages per day.
 * - `groupMessageRepository.find`: numbers of this group only, an answer in parts with all its messages.
 */
import type { TelegramMessage } from "../../runtime/telegram/inbound.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { groupMessageRepository } from "../message-links/group-message-repository.js";
import { REPLY_BUTTON_PRESS_MESSAGE_ID_BASE } from "../reply-buttons/reply-button-press.js";
import { recordVerifiedHumanTelegramMessage } from "../telegram-group-journal.integration-fixtures.js";
import { telegramGroupJournalRepository } from "../telegram-group-journal-repository.js";
import { listGroupHistoryTopics } from "./group-history-topics.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL ?? "").pathname.endsWith("_test")) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

const PEOPLE = {
  anna: { firstName: "Анна", id: "101", isBot: false, username: "anna" },
  boris: { firstName: "Борис", id: "102", isBot: false, username: "boris" },
} as const;

let familyId = "";
let nextMessageId = 100;

async function createGroup(chatId: string): Promise<string> {
  return (await database().query<{ id: string }>(
    `INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode)
     VALUES ($1, $2, 'Группа', 'external', 'all') RETURNING id`,
    [familyId, chatId],
  )).rows[0]!.id;
}

/** Records one message and returns its record number and Telegram id. */
async function say(groupId: string, input: { at: string; replyTo?: string; text: string; who?: keyof typeof PEOPLE }) {
  const messageId = String(nextMessageId += 1);
  const chat = { id: "-1001", title: "Группа", type: "supergroup" } as const;
  const from = PEOPLE[input.who ?? "anna"];
  const result = await recordVerifiedHumanTelegramMessage(groupId, {
    attachments: [], caption: "", chat, from, messageId,
    raw: { date: Date.parse(input.at) / 1_000 },
    ...(input.replyTo === undefined ? {} : { replyToMessage: { chat, from, messageId: input.replyTo } }),
    text: input.text,
  } as unknown as TelegramMessage);
  return { messageId, number: result.sequenceId };
}

const search = (groupId: string, input: Record<string, unknown>) => telegramGroupJournalRepository.search({
  allTopics: true, anchorEntryId: null, beforeSequence: null, groupId, limit: 25, messageThreadId: null, ...input,
});

describeWithDatabase("group history beyond one page", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE telegram_group_messages, telegram_groups, family_memberships, users, families CASCADE");
    familyId = (await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('История') RETURNING id")).rows[0]!.id;
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it("counts every match, on the first page and on the next one", async () => {
    const group = await createGroup("-1001");
    for (let index = 0; index < 5; index += 1) await say(group, { at: `2026-12-2${index}T10:00:00Z`, text: `кондиционер ${index}` });
    await say(group, { at: "2026-12-25T10:00:00Z", text: "про погоду" });

    const first = await search(group, { limit: 2, query: "кондиционер" });
    expect(first).toMatchObject({ nextBeforeSequence: "4", total: 5 });
    expect(first.entries.map((entry) => entry.sequenceId)).toEqual(["4", "5"]);

    const next = await search(group, { beforeSequence: "4", limit: 2, query: "кондиционер" });
    expect(next).toMatchObject({ nextBeforeSequence: "2", total: 5 });
    expect(await search(group, { limit: 1, query: "холодильник" })).toEqual({ entries: [], nextBeforeSequence: null, total: 0 });
    expect(await search(group, { limit: 1, participant: "boris" })).toMatchObject({ total: 0 });
  });

  it("reads a whole discussion from any of its messages and says where it began", async () => {
    const group = await createGroup("-1001");
    const root = await say(group, { at: "2026-12-20T10:00:00Z", text: "переходим на новую модель?" });
    const other = await say(group, { at: "2026-12-20T10:01:00Z", text: "кто брал билеты" });
    const yes = await say(group, { at: "2026-12-20T10:02:00Z", replyTo: root.messageId, text: "да", who: "boris" });
    const no = await say(group, { at: "2026-12-20T10:03:00Z", replyTo: root.messageId, text: "нет, дорого" });
    const why = await say(group, { at: "2026-12-21T10:00:00Z", replyTo: yes.messageId, text: "почему да?" });
    await say(group, { at: "2026-12-21T10:01:00Z", replyTo: other.messageId, text: "я", who: "boris" });

    const whole = await search(group, { threadOf: why.number });
    expect(whole.entries.map((entry) => entry.sequenceId)).toEqual([root.number, yes.number, no.number, why.number]);
    expect(whole).toMatchObject({ threadRoot: root.number, total: 4 });

    expect(await search(group, { participant: "boris", threadOf: no.number })).toMatchObject({ threadRoot: root.number, total: 1 });
  });

  it("refuses a discussion of a message this group does not hold", async () => {
    const group = await createGroup("-1001");
    const foreign = await createGroup("-1002");
    for (let index = 0; index < 3; index += 1) await say(foreign, { at: "2026-12-20T10:00:00Z", text: "чужое" });

    await expect(search(group, { threadOf: "3" })).rejects.toMatchObject({ code: "AGENT_GROUP_HISTORY_MESSAGE_NOT_FOUND" });
  });

  it("ranks the discussions of a period by their messages and counts the days", async () => {
    const group = await createGroup("-1001");
    const old = await say(group, { at: "2026-12-10T10:00:00Z", text: "старая тема" });
    const big = await say(group, { at: "2026-12-20T10:00:00Z", text: "фабрики или bb" });
    await say(group, { at: "2026-12-20T11:00:00Z", text: "без ответа" });
    const reply = await say(group, { at: "2026-12-20T12:00:00Z", replyTo: big.messageId, text: "bb", who: "boris" });
    await say(group, { at: "2026-12-21T09:00:00Z", replyTo: reply.messageId, text: "почему" });
    await say(group, { at: "2026-12-21T10:00:00Z", replyTo: old.messageId, text: "вернёмся?", who: "boris" });
    await say(group, { at: "2026-12-21T11:00:00Z", replyTo: old.messageId, text: "давайте" });
    await say(group, { at: "2026-12-30T10:00:00Z", replyTo: big.messageId, text: "после периода" });

    const period = { from: new Date("2026-12-20T00:00:00Z"), groupId: group, timezone: null, to: new Date("2026-12-22T00:00:00Z") };
    const result = await listGroupHistoryTopics({ ...period, limit: 10 });

    expect(result.days).toEqual([{ date: "2026-12-20", messages: 3 }, { date: "2026-12-21", messages: 3 }]);
    expect(result.messages).toBe(6);
    expect(result.topics.map((topic) => ({
      messages: topic.messages, number: topic.start.sequenceId, participants: topic.participants, text: topic.start.contentText,
    }))).toEqual([
      { messages: 2, number: old.number, participants: 2, text: "старая тема" },
      { messages: 3, number: big.number, participants: 2, text: "фабрики или bb" },
    ]);
    // On the clock of Moscow a message of 21:30 UTC belongs to the next day.
    await say(group, { at: "2026-12-20T21:30:00Z", text: "за полночь" });
    expect((await listGroupHistoryTopics({ ...period, limit: 1, timezone: "Europe/Moscow" })).days)
      .toEqual([{ date: "2026-12-20", messages: 3 }, { date: "2026-12-21", messages: 4 }]);
    expect((await listGroupHistoryTopics({ ...period, limit: 1 })).topics.map((topic) => topic.start.sequenceId)).toEqual([big.number]);
  });

  it("finds messages by number inside one group and keeps the parts of a long answer", async () => {
    const group = await createGroup("-1001");
    const foreign = await createGroup("-1002");
    const asked = await say(group, { at: "2026-12-20T10:00:00Z", text: "вопрос" });
    for (let index = 0; index < 4; index += 1) await say(foreign, { at: "2026-12-20T10:00:00Z", text: "чужое" });
    const answer = await telegramGroupJournalRepository.recordAgentResponse({
      applicationSessionId: null, contentText: "длинный ответ", deliveredAt: new Date("2026-12-20T10:01:00Z"),
      groupId: group, messageThreadId: null, replyToEntryId: null, telegramMessageIds: ["9002", "9001"],
    });

    const found = await groupMessageRepository.find(group, [asked.number, answer.sequenceId, "4"]);

    expect([...found.keys()].sort()).toEqual([asked.number, answer.sequenceId].sort());
    expect(found.get(asked.number)).toMatchObject({ actorKind: "user", senderUsername: "anna", telegramMessageIds: [asked.messageId] });
    expect(found.get(answer.sequenceId)?.telegramMessageIds).toEqual(["9001", "9002"]);
  });

  it("does not find a tapped button: its record has no message in Telegram", async () => {
    const group = await createGroup("-1001");
    nextMessageId = REPLY_BUTTON_PRESS_MESSAGE_ID_BASE + 7;
    const press = await say(group, { at: "2026-12-20T10:00:00Z", text: "[Tapped button «Суббота»]" });
    nextMessageId = 100;

    expect((await groupMessageRepository.find(group, [press.number])).size).toBe(0);
  });
});
