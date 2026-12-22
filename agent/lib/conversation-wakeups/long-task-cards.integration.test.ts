/**
 * PostgreSQL integration tests of the long-task cards of a chat (#618).
 *
 * Constructs covered:
 * - A private chat reads its author's own wake-ups in the conversation: open ones first, then paused ones, then those
 *   that ended within a week; an isolated scenario, another person's wake-up and an old ended one stay out.
 * - A family group reads the wake-ups of its own topic only.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { AgentScheduleAuthorization } from "../agent-schedules/agent-schedule-context.js";
import { agentScheduleRepository } from "../agent-schedules/agent-schedule-repository.js";
import { closeDatabase, database } from "../database.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { telegramIngressRepository } from "../telegram-ingress-repository.js";
import { NO_BURSTS } from "../telegram-ingress.test-fixtures.js";
import { longTaskCardsRepository } from "./long-task-cards.js";

const integrationTestsEnabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const integrationDatabaseUrl = process.env.DATABASE_URL;
if (integrationTestsEnabled && (!integrationDatabaseUrl || !new URL(integrationDatabaseUrl).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
}
const describeWithDatabase = integrationTestsEnabled ? describe : describe.skip;
const LEASE = 60_000;

describeWithDatabase("long-task cards", () => {
  let auth: AgentScheduleAuthorization;
  let familyId: string;
  let userId: string;

  async function create(title: string, executionContext: "conversation" | "isolated" = "conversation") {
    return await agentScheduleRepository.create(auth, {
      executionContext,
      firstRunAt: new Date(Date.now() + 60 * 60_000),
      maxRuns: 20,
      operationKey: `create-${title}`,
      recurrence: { interval: 1, kind: "daily" },
      scenarioPrompt: `Состояние: ${title}`,
      scope: "personal",
      timezone: "Europe/Moscow",
      title,
      userRequest: `Поручение: ${title}`,
    });
  }

  beforeEach(async () => {
    await database().query(
      `TRUNCATE telegram_ingress_wakeups, agent_schedule_runs, agent_schedule_operations, agent_schedules,
         telegram_turn_interjections, telegram_ingress_ignored_updates,
         telegram_ingress_updates, telegram_ingress_continuation_aliases, telegram_ingress_queues, telegram_final_deliveries,
         conversation_session_routes, conversation_sessions, conversation_route_generations, telegram_groups,
         application_conversations, family_memberships, users, families, operational_incidents, agent_session_state CASCADE`,
    );
    familyId = (await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Карточки') RETURNING id")).rows[0]!.id;
    userId = (await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ('101', 'Владелец') RETURNING id",
    )).rows[0]!.id;
    await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')", [familyId, userId]);
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: "101::", familyId, groupId: null, kind: "canonical", now: new Date(),
      scope: "personal", telegramForumTopicId: null, userId,
    });
    await sessionRepository.bindAgentSession(session.id, "ses_agent_1");
    await telegramIngressRepository.enqueue({
      continuationKey: "101::",
      payload: {
        message: { chat: { id: 101, type: "private" }, from: { id: 101, is_bot: false }, message_id: 1000, text: "дело" },
        update_id: 1000,
      },
      updateId: "1000",
    });
    const claim = await telegramIngressRepository.claimNext(LEASE, NO_BURSTS);
    await telegramIngressRepository.complete(claim!.updateId, claim!.leaseToken);
    auth = {
      applicationSessionId: session.id, familyId, forumTopicId: null, groupId: null, groupType: null,
      messageThreadId: null, role: "owner", telegramChatId: "101", telegramChatType: "private",
      telegramUpdateId: "1000", telegramUserId: "101", userId,
    };
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it("reads the author's own tasks of a private chat, open first, and ended ones for a week", async () => {
    // A chat holds three open wake-ups at most: each one leaves the open set before the next is made.
    const ended = await create("Справка");
    await database().query("UPDATE agent_schedules SET status = 'completed', updated_at = now() - interval '2 days' WHERE id = $1", [ended.id]);
    const old = await create("Старое дело");
    await database().query("UPDATE agent_schedules SET status = 'completed', updated_at = now() - interval '8 days' WHERE id = $1", [old.id]);
    const paused = await create("Доставка");
    await database().query("UPDATE agent_schedules SET status = 'paused' WHERE id = $1", [paused.id]);
    const otherUser = (await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ('202', 'Другой') RETURNING id",
    )).rows[0]!.id;
    const foreign = await create("Чужое");
    await database().query("UPDATE agent_schedules SET author_user_id = $2 WHERE id = $1", [foreign.id, otherUser]);
    await create("Дайджест", "isolated");
    const open = await create("Возврат");

    const cards = await longTaskCardsRepository.list({ authorUserId: userId, familyId, kind: "personal", telegramChatId: "101" });

    expect(cards.map((card) => card.title)).toEqual(["Возврат", "Доставка", "Справка"]);
    expect(cards[0]).toMatchObject({
      recurrence: { interval: 1, kind: "daily" }, requestedNextRunAt: null, scheduleId: open.id, state: "Состояние: Возврат",
      status: "active", userRequest: "Поручение: Возврат",
    });
    expect(cards[0]!.rhythmAnchorLocal).toBe(open.nextRunAtLocal!.slice(0, 16));
  });

  it("reads a family group's tasks of its own topic only", async () => {
    const group = (await database().query<{ id: string }>(
      `INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
       VALUES ($1, '-1001', 'Семья', 'family_private', 'all', '{}') RETURNING id`,
      [familyId],
    )).rows[0]!.id;
    const topic = await create("Ремонт");
    const other = await create("Отпуск");
    for (const [id, thread] of [[topic.id, "7"], [other.id, "8"]] as const) {
      await database().query(
        `UPDATE agent_schedules SET scope = 'family', owner_user_id = NULL, group_id = $2, telegram_chat_id = '-1001', message_thread_id = $3
          WHERE id = $1`,
        [id, group, thread],
      );
    }

    const cards = await longTaskCardsRepository.list({
      familyId, groupId: group, kind: "family", messageThreadId: "7", telegramChatId: "-1001",
    });

    expect(cards.map((card) => card.title)).toEqual(["Ремонт"]);
  });
});
