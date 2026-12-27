/**
 * The person's scheduled tasks between a topic and the common chat (#644).
 *
 * Exports:
 * - `PlacedSchedule`: a task and the topic it writes to.
 * - `privateTopicSchedules`: lists, checks and moves them inside the caller's transaction.
 *
 * Key constructs:
 * - A separate scenario only writes to a place. `home_topic_id` remembers its topic while topics are off, and switching
 *   them on puts it back.
 * - A wake-up goes on with a conversation. When its topic goes away it moves into the common chat's conversation for good:
 *   its card carries what it needs, and a conversation cannot be moved back.
 * - A running task is held by its run together with its place, and its delivery is refused when they part. So nothing is
 *   moved while one runs: the person is asked to repeat in a minute.
 */
import type { PoolClient } from "pg";

import { telegramContinuationToken } from "../../runtime/telegram/api.js";
import { AppError } from "../app-error.js";

export interface PlacedSchedule {
  readonly id: string;
  readonly kind: "scenario" | "wakeup";
  readonly status: string;
  readonly title: string;
  readonly topicId: string | null;
}

const OPEN = "schedule.status IN ('active', 'leased', 'paused')";
const PERSONAL = "schedule.scope = 'personal' AND schedule.telegram_chat_id = $1";

export const privateTopicSchedules = {
  async list(client: Pick<PoolClient, "query">, telegramChatId: string): Promise<PlacedSchedule[]> {
    const { rows } = await client.query<{ execution_context: string; id: string; status: string; title: string; topic_id: string | null }>(
      `SELECT schedule.id::text, schedule.title, schedule.status::text, schedule.execution_context::text, topic.id::text AS topic_id
         FROM agent_schedules schedule
         LEFT JOIN private_chat_topics topic ON topic.telegram_chat_id = schedule.telegram_chat_id AND topic.message_thread_id = schedule.message_thread_id AND topic.deleted_at IS NULL
        WHERE ${PERSONAL} AND ${OPEN} ORDER BY schedule.created_at, schedule.id`,
      [telegramChatId],
    );
    return rows.map((row) => ({ id: row.id, kind: row.execution_context === "conversation" ? "wakeup" : "scenario", status: row.status, title: row.title, topicId: row.topic_id }));
  },

  /** Locks the chat's tasks for the transaction and refuses while one of the named ones, or of the named topic, runs. */
  async requireNoneRunning(client: PoolClient, telegramChatId: string, of: { readonly messageThreadId: string } | { readonly scheduleIds: readonly string[] } | "topics"): Promise<void> {
    const { rows } = await client.query<{ home_topic_id: string | null; id: string; message_thread_id: string | null; status: string; title: string }>(
      `SELECT schedule.id::text, schedule.message_thread_id::text, schedule.home_topic_id::text, schedule.status::text, schedule.title FROM agent_schedules schedule WHERE ${PERSONAL} AND ${OPEN} FOR UPDATE`,
      [telegramChatId],
    );
    const running = rows.find((row) => row.status === "leased" && (of === "topics"
      ? row.message_thread_id !== null || row.home_topic_id !== null
      : "scheduleIds" in of ? of.scheduleIds.includes(row.id) : row.message_thread_id === of.messageThreadId));
    if (running !== undefined) {
      throw new AppError("AGENT_CHAT_TOPIC_SCHEDULE_RUNNING", `Сценарий «${running.title}» сейчас выполняется, поэтому ничего не изменено. Повторите через минуту`, { isExpectedRefusal: true });
    }
  },

  async placeScenarios(client: PoolClient, telegramChatId: string, scheduleIds: readonly string[], topic: { readonly id: string; readonly messageThreadId: string } | null): Promise<void> {
    await client.query(
      `UPDATE agent_schedules schedule SET message_thread_id = $3::bigint, forum_topic_id = $3::bigint, home_topic_id = $4::uuid, updated_at = now()
        WHERE ${PERSONAL} AND schedule.id = ANY($2::uuid[]) AND schedule.execution_context <> 'conversation'`,
      [telegramChatId, scheduleIds, topic?.messageThreadId ?? null, topic?.id ?? null],
    );
  },

  /** Topics are on again: every scenario goes back to its topic. */
  async returnHome(client: PoolClient, telegramChatId: string): Promise<void> {
    await client.query(
      `UPDATE agent_schedules schedule SET message_thread_id = topic.message_thread_id, forum_topic_id = topic.message_thread_id, updated_at = now()
         FROM private_chat_topics topic
        WHERE ${PERSONAL} AND topic.id = schedule.home_topic_id AND topic.deleted_at IS NULL AND schedule.message_thread_id IS NULL
          AND schedule.execution_context <> 'conversation'`,
      [telegramChatId],
    );
  },

  /** Tasks of one topic, or of all of them, write to the common chat. `forget` is for a topic that is gone for good. */
  async leaveTopics(client: PoolClient, telegramChatId: string, options: { readonly forget: boolean; readonly messageThreadId: string | null }): Promise<void> {
    const params = [telegramChatId, options.messageThreadId];
    if (options.forget) {
      // Also of a scenario that writes to the common chat now: it would seem to have a topic to return to.
      await client.query(
        `UPDATE agent_schedules schedule SET home_topic_id = NULL FROM private_chat_topics topic
          WHERE ${PERSONAL} AND topic.id = schedule.home_topic_id AND topic.message_thread_id = $2::bigint AND schedule.message_thread_id IS NULL`,
        params,
      );
    }
    await client.query(
      `UPDATE agent_schedules schedule SET message_thread_id = NULL, forum_topic_id = NULL, updated_at = now(),
              home_topic_id = CASE WHEN $3::boolean THEN NULL ELSE coalesce(schedule.home_topic_id, (
                SELECT topic.id FROM private_chat_topics topic
                 WHERE topic.telegram_chat_id = schedule.telegram_chat_id AND topic.message_thread_id = schedule.message_thread_id AND topic.deleted_at IS NULL)) END
        WHERE ${PERSONAL} AND schedule.execution_context <> 'conversation' AND schedule.message_thread_id IS NOT NULL
          AND ($2::bigint IS NULL OR schedule.message_thread_id = $2)`,
      [...params, options.forget],
    );
    // Found by the route a wake-up is started by (`loadLiveConversationSession`): the key of a replaced conversation may be
    // another one. The common chat has a route as soon as the person has ever written there.
    await client.query(
      `UPDATE agent_schedules schedule
          SET message_thread_id = NULL, forum_topic_id = NULL, updated_at = now(),
              conversation_session_id = coalesce((SELECT session.id FROM conversation_session_routes route JOIN conversation_sessions session ON session.id = route.session_id
                WHERE route.base_continuation_token = $3 AND session.kind = 'canonical' AND session.retired_at IS NULL), schedule.conversation_session_id),
              ingress_queue_id = coalesce((SELECT alias.queue_id FROM telegram_ingress_continuation_aliases alias WHERE alias.continuation_key = $3), schedule.ingress_queue_id)
        WHERE ${PERSONAL} AND schedule.execution_context = 'conversation' AND schedule.message_thread_id IS NOT NULL
          AND ($2::bigint IS NULL OR schedule.message_thread_id = $2)`,
      [...params, telegramContinuationToken({ chatId: telegramChatId })],
    );
  },
};
