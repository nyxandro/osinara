/**
 * What a person does with the topics of their chat, on a real database (#644).
 *
 * Constructs covered:
 * - Telegram's one switch is on while at least one chat needs it, and a refusal of Telegram leaves everything as it was.
 * - Scenarios leave their topic when topics are off and come back with them; a deleted topic gives them up for good.
 * - A wake-up of a topic goes on in the common conversation when its topic goes away.
 * - A task set in a topic belongs to it from the start, and one resumed elsewhere follows the person.
 * - Nothing moves while a scenario runs, and another person's chat is never touched.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { agentScheduleRepository } from "../agent-schedules/agent-schedule-repository.js";
import { AppError } from "../app-error.js";
import { type DueScheduleCheck, scheduleCheckRepository } from "../schedule-checks/schedule-check-repository.js";
import { loadLiveConversationSession } from "../conversation-wakeups/conversation-live-session.js";
import { longTaskCardsRepository } from "../conversation-wakeups/long-task-cards.js";
import { closeDatabase, database } from "../database.js";
import type { PrivateTopicChat } from "./private-topic-repository.js";
import { createPrivateTopicService, PRIVATE_TOPICS_MAX } from "./private-topic-service.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL ?? "").pathname.endsWith("_test")) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
}

let nextThread = 700;
function telegramDouble() {
  return {
    createTopic: vi.fn(async (_chat: string, _title: string) => String(nextThread += 1)),
    deleteTopic: vi.fn(async (_chat: string, _thread: string) => true),
    renameTopic: vi.fn(async (_chat: string, _thread: string, _title: string) => undefined),
    switchTopics: vi.fn(async (_enabled: boolean) => undefined),
  };
}

async function person(telegramId: string): Promise<PrivateTopicChat> {
  const familyId = (await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Семья') RETURNING id")).rows[0]!.id;
  const userId = (await database().query<{ id: string }>("INSERT INTO users (telegram_user_id, display_name) VALUES ($1, 'Анна') RETURNING id", [telegramId])).rows[0]!.id;
  await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')", [familyId, userId]);
  return { familyId, telegramChatId: telegramId, userId };
}

async function conversation(chat: PrivateTopicChat, thread: string): Promise<{ queueId: string; sessionId: string }> {
  const key = `${chat.telegramChatId}:${thread}:`;
  const sessionId = (await database().query<{ id: string }>(
    `INSERT INTO conversation_sessions (thread_id, generation, family_id, owner_user_id, scope, kind, telegram_forum_topic_id, conversation_key, continuation_token, agent_session_id, started_at, last_activity_at)
     VALUES (gen_random_uuid(), 0, $1, $2, 'personal', 'canonical', $3::bigint, $4 || '55', $4 || '55', 'agent-' || $4, now(), now()) RETURNING id`,
    [chat.familyId, chat.userId, thread === "" ? null : thread, key],
  )).rows[0]!.id;
  // Its key is a reply's: the conversation was replaced on one. The chat still finds it by the route.
  await database().query("INSERT INTO conversation_session_routes (base_continuation_token, session_id) VALUES ($1, $2)", [key, sessionId]);
  const queueId = (await database().query<{ id: string }>("INSERT INTO telegram_ingress_queues (current_continuation_key) VALUES ($1) RETURNING id", [key])).rows[0]!.id;
  await database().query("INSERT INTO telegram_ingress_continuation_aliases (queue_id, continuation_key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [queueId, key]);
  return { queueId, sessionId };
}

async function schedule(chat: PrivateTopicChat, input: { bound?: { queueId: string; sessionId: string }; thread?: string; title: string }): Promise<string> {
  return (await database().query<{ id: string }>(
    `INSERT INTO agent_schedules (family_id, owner_user_id, author_user_id, scope, title, user_request, scenario_prompt, timezone, recurrence_kind, recurrence_interval,
       recurrence_anchor_local, recurrence_anchor_at, next_run_at, telegram_chat_id, telegram_chat_type, message_thread_id, forum_topic_id, max_runs, execution_context,
       conversation_session_id, ingress_queue_id)
     VALUES ($1, $2, $2, 'personal', $3, 'просьба', 'задание', 'Europe/Moscow', 'daily', 1, now(), now(), now() + interval '1 day', $4, 'private', $5::bigint, $5::bigint, $6, $7, $8, $9) RETURNING id`,
    [chat.familyId, chat.userId, input.title, chat.telegramChatId, input.thread ?? null, input.bound === undefined ? null : 10, input.bound === undefined ? "isolated" : "conversation",
      input.bound?.sessionId ?? null, input.bound?.queueId ?? null],
  )).rows[0]!.id;
}

const lease = async (id: string) => await database().query(
  "UPDATE agent_schedules SET status = 'leased', lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 hour' WHERE id = $1", [id],
);
const placeOf = async (id: string) => (await database().query<{ conversation_session_id: string | null; forum: string | null; ingress_queue_id: string | null; thread: string | null }>(
  "SELECT message_thread_id::text AS thread, forum_topic_id::text AS forum, conversation_session_id::text, ingress_queue_id::text FROM agent_schedules WHERE id = $1", [id],
)).rows[0]!;

(enabled ? describe : describe.skip)("privateTopicService", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE private_topic_chats, agent_schedules, conversation_sessions, telegram_ingress_queues, users, families CASCADE");
  });
  afterAll(closeDatabase);

  it("keeps Telegram's switch on while anybody needs topics", async () => {
    const [anna, boris] = [await person("101"), await person("102")];
    const telegram = telegramDouble();
    const service = createPrivateTopicService(telegram);
    await service.create(anna, { brief: null, title: "Ремонт" });
    await service.turnOn(boris);
    expect(telegram.switchTopics.mock.calls.every(([on]) => on)).toBe(true);
    telegram.switchTopics.mockClear();

    expect(await service.turnOff(anna)).toEqual({ tabsStay: true });
    expect(telegram.switchTopics).not.toHaveBeenCalled();
    expect(await service.turnOff(boris)).toEqual({ tabsStay: false });
    expect(telegram.switchTopics).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("changes nothing when Telegram refuses", async () => {
    const anna = await person("101");
    const telegram = telegramDouble();
    telegram.switchTopics.mockRejectedValueOnce(new AppError("AGENT_CHAT_TOPICS_PROVIDER_FAILED", "отказ"));
    const service = createPrivateTopicService(telegram);

    await expect(service.create(anna, { brief: null, title: "Ремонт" })).rejects.toMatchObject({ code: "AGENT_CHAT_TOPICS_PROVIDER_FAILED" });
    expect(await service.overview("101")).toEqual({ enabled: false, schedules: [], topics: [] });
    // A topic Telegram did not make: the switch it needed goes off again, for nobody uses topics.
    telegram.switchTopics.mockClear();
    telegram.createTopic.mockRejectedValueOnce(new AppError("AGENT_CHAT_TOPICS_PROVIDER_FAILED", "отказ"));
    await expect(service.create(anna, { brief: null, title: "Ремонт" })).rejects.toMatchObject({ code: "AGENT_CHAT_TOPICS_PROVIDER_FAILED" });
    expect(telegram.switchTopics.mock.calls).toEqual([[true], [false]]);
    expect((await service.overview("101")).enabled).toBe(false);
  });

  it("deletes a topic it could not record, and does not keep the switch on for a person who left", async () => {
    const [anna, boris] = [await person("101"), await person("102")];
    const telegram = telegramDouble();
    const service = createPrivateTopicService(telegram);
    telegram.createTopic.mockResolvedValueOnce("0");
    await expect(service.create(anna, { brief: null, title: "Ремонт" })).rejects.toThrow(/private_chat_topics/u);
    expect(telegram.deleteTopic).toHaveBeenCalledExactlyOnceWith("101", "0");

    await service.turnOn(boris);
    await service.turnOn(anna);
    await database().query("DELETE FROM family_memberships WHERE user_id = $1", [boris.userId]);
    expect(await service.turnOff(anna)).toEqual({ tabsStay: false });
    expect(telegram.switchTopics).toHaveBeenLastCalledWith(false);
  });

  it("makes a topic once, however the title is written, and no more than the limit", async () => {
    const anna = await person("101");
    const telegram = telegramDouble();
    const service = createPrivateTopicService(telegram);
    const first = await service.create(anna, { brief: "Плитка выбрана", title: "Ремонт" });
    expect(await service.create(anna, { brief: null, title: "ремонт" })).toEqual({ created: false, topic: first.topic });
    for (let index = 1; index < PRIVATE_TOPICS_MAX; index += 1) await service.create(anna, { brief: null, title: `Тема ${index}` });
    await expect(service.rename(anna, first.topic.id, "тема 1")).rejects.toMatchObject({ code: "AGENT_CHAT_TOPIC_TITLE_TAKEN" });
    await service.turnOff(anna);
    telegram.switchTopics.mockClear();
    // Refused before the switch: one person's extra topic must not turn topics on for everybody.
    await expect(service.create(anna, { brief: null, title: "Лишняя" })).rejects.toMatchObject({ code: "AGENT_CHAT_TOPIC_LIMIT_REACHED" });
    expect(telegram.switchTopics).not.toHaveBeenCalled();
  });

  it("takes scenarios out of a topic with topics off and brings them back", async () => {
    const [anna, boris] = [await person("101"), await person("102")];
    const service = createPrivateTopicService(telegramDouble());
    const { topic } = await service.create(anna, { brief: null, title: "Сводки" });
    const digest = await schedule(anna, { title: "Сводка" });
    const foreign = await schedule(boris, { title: "Чужая" });

    await expect(service.place(anna, [foreign], topic.id)).rejects.toMatchObject({ code: "AGENT_SCHEDULE_NOT_FOUND" });
    expect(await service.place(anna, [digest], topic.id)).toMatchObject([{ id: digest, topicId: topic.id }]);
    expect(await placeOf(digest)).toMatchObject({ forum: topic.messageThreadId, thread: topic.messageThreadId });

    await service.turnOff(anna);
    expect(await placeOf(digest)).toMatchObject({ forum: null, thread: null });
    await expect(service.place(anna, [digest], topic.id)).rejects.toMatchObject({ code: "AGENT_CHAT_TOPICS_OFF" });
    await service.turnOn(anna);
    expect(await placeOf(digest)).toMatchObject({ thread: topic.messageThreadId });

    await service.place(anna, [digest], null);
    await service.turnOff(anna);
    await service.turnOn(anna);
    expect(await placeOf(digest)).toMatchObject({ thread: null });
  });

  it("gives a deleted topic up for good, and finishes a deletion Telegram already made", async () => {
    const anna = await person("101");
    const telegram = telegramDouble();
    const service = createPrivateTopicService(telegram);
    const { topic } = await service.create(anna, { brief: null, title: "Сводки" });
    const digest = await schedule(anna, { title: "Сводка" });
    await service.place(anna, [digest], topic.id);
    await service.turnOff(anna);
    telegram.switchTopics.mockClear();
    telegram.deleteTopic.mockResolvedValueOnce(false);

    await expect(service.delete(anna, topic.id, "Ремонт")).rejects.toMatchObject({ code: "AGENT_CHAT_TOPIC_NOT_FOUND" });
    expect(telegram.deleteTopic).not.toHaveBeenCalled();
    expect(await service.delete(anna, topic.id, "Сводки")).toEqual({ title: "Сводки" });
    // Telegram manages topics only with the switch on: it goes on for the call and off again.
    expect(telegram.switchTopics.mock.calls).toEqual([[true], [false]]);
    // It has no topic to return to, so its run in the common chat keeps nobody from turning topics on.
    await lease(digest);
    await service.turnOn(anna);
    expect(await placeOf(digest)).toMatchObject({ thread: null });
    await expect(service.delete(anna, topic.id, "Сводки")).rejects.toMatchObject({ code: "AGENT_CHAT_TOPIC_NOT_FOUND" });
  });

  it("moves a wake-up of a topic into the common conversation when the topic goes away", async () => {
    const anna = await person("101");
    const service = createPrivateTopicService(telegramDouble());
    const { topic } = await service.create(anna, { brief: null, title: "Ремонт" });
    const common = await conversation(anna, "");
    const inTopic = await conversation(anna, topic.messageThreadId);
    const wakeup = await schedule(anna, { bound: inTopic, thread: topic.messageThreadId, title: "Вернуться к плитке" });

    await expect(service.place(anna, [wakeup], null)).rejects.toMatchObject({ code: "AGENT_CHAT_TOPIC_WAKEUP_STAYS" });
    await service.turnOff(anna);
    expect(await placeOf(wakeup)).toEqual({ conversation_session_id: common.sessionId, forum: null, ingress_queue_id: common.queueId, thread: null });
    // What its next run looks for: a live conversation of the common chat that is the schedule's own.
    const client = await database().connect();
    try {
      expect(await loadLiveConversationSession(client, { baseContinuationToken: "101::", conversationSessionId: common.sessionId })).toMatchObject({ applicationSessionId: common.sessionId });
    } finally {
      client.release();
    }
  });

  it("keeps a task in the topic it was set in, and takes it along when it is resumed elsewhere", async () => {
    const anna = await person("101");
    const service = createPrivateTopicService(telegramDouble());
    const { topic } = await service.create(anna, { brief: null, title: "Ремонт" });
    const places = { common: await conversation(anna, ""), topic: await conversation(anna, topic.messageThreadId) };
    let update = 1;
    const auth = async (place: keyof typeof places) => {
      const telegramUpdateId = String(update += 1);
      await database().query("INSERT INTO telegram_ingress_updates (update_id, queue_id, ingress_continuation_key, payload) VALUES ($1, $2, '101::', '{}')", [telegramUpdateId, places[place].queueId]);
      const thread = place === "topic" ? topic.messageThreadId : null;
      return {
        applicationSessionId: places[place].sessionId, familyId: anna.familyId, forumTopicId: thread, groupId: null, groupType: null, messageThreadId: thread,
        role: "owner" as const, telegramChatId: "101", telegramChatType: "private" as const, telegramUpdateId, telegramUserId: "101", userId: anna.userId,
      };
    };
    const task = (executionContext: "conversation" | "isolated") => ({
      executionContext, firstRunAt: new Date(Date.now() + 3_600_000), ...(executionContext === "conversation" ? { maxRuns: 5 } : {}), operationKey: `create-${executionContext}`,
      recurrence: { interval: 1, kind: "daily" as const }, scenarioPrompt: "Проверить плитку", scope: "personal" as const, timezone: "Europe/Moscow", title: "Плитка", userRequest: "Следи за плиткой",
    });
    const scenario = await agentScheduleRepository.create(await auth("topic"), task("isolated"));
    const wakeup = await agentScheduleRepository.create(await auth("topic"), task("conversation"));

    expect(await placeOf(scenario.id)).toMatchObject({ forum: topic.messageThreadId, thread: topic.messageThreadId });
    expect(await placeOf(wakeup.id)).toMatchObject({ conversation_session_id: places.topic.sessionId, thread: topic.messageThreadId });
    expect(await longTaskCardsRepository.list({ authorUserId: anna.userId, familyId: anna.familyId, kind: "personal", telegramChatId: "101" })).toMatchObject([{ scheduleId: wakeup.id, topicTitle: "Ремонт" }]);
    // The scenario remembers the topic it was set in, as if it had been placed there.
    await service.turnOff(anna);
    await service.turnOn(anna);
    expect(await placeOf(scenario.id)).toMatchObject({ thread: topic.messageThreadId });

    // The wake-up went into the common conversation with topics off; the person pauses it there and resumes it in the topic.
    expect(await placeOf(wakeup.id)).toMatchObject({ conversation_session_id: places.common.sessionId, thread: null });
    await agentScheduleRepository.update(await auth("common"), wakeup.id, { enabled: false, operationKey: "pause-1" });
    await agentScheduleRepository.update(await auth("topic"), wakeup.id, { enabled: true, operationKey: "resume-1" });
    expect(await placeOf(wakeup.id)).toMatchObject({ conversation_session_id: places.topic.sessionId, forum: topic.messageThreadId, thread: topic.messageThreadId });
  });

  it("runs the script of a scenario in the common chat's sandbox, or in the topic's when there is no other", async () => {
    const anna = await person("101");
    const check = { conversationSessionId: null, executionContext: "isolated", forumTopicId: "700", groupId: null, messageThreadId: "700", scope: "personal", telegramChatId: "101" } as unknown as DueScheduleCheck;
    const sandbox = async () => (await scheduleCheckRepository.chatSandbox(check))?.applicationSessionId ?? null;

    expect(await sandbox()).toBeNull();
    const inTopic = await conversation(anna, "700");
    expect(await sandbox()).toBe(inTopic.sessionId);
    const common = await conversation(anna, "");
    expect(await sandbox()).toBe(common.sessionId);
  });

  it("moves nothing while a scenario of a topic runs", async () => {
    const anna = await person("101");
    const service = createPrivateTopicService(telegramDouble());
    const { topic } = await service.create(anna, { brief: null, title: "Сводки" });
    const digest = await schedule(anna, { title: "Сводка" });
    await service.place(anna, [digest], topic.id);
    await lease(digest);

    for (const change of [() => service.turnOff(anna), () => service.delete(anna, topic.id, "Сводки"), () => service.place(anna, [digest], null)]) {
      await expect(change()).rejects.toMatchObject({ code: "AGENT_CHAT_TOPIC_SCHEDULE_RUNNING" });
    }
    expect((await service.overview("101")).enabled).toBe(true);
    expect(await placeOf(digest)).toMatchObject({ thread: topic.messageThreadId });

    // Nor back into its topic: the person would hear that the scenarios are there again.
    await database().query("UPDATE agent_schedules SET status = 'active', lease_token = NULL, lease_expires_at = NULL WHERE id = $1", [digest]);
    await service.turnOff(anna);
    await lease(digest);
    await expect(service.turnOn(anna)).rejects.toMatchObject({ code: "AGENT_CHAT_TOPIC_SCHEDULE_RUNNING" });
  });
});
