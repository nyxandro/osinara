/**
 * Topics of private chats (#644): which chats use them and which topics they have.
 *
 * Exports:
 * - `PrivateTopic`: a topic as the model and the turn see it.
 * - `privateTopicRepository`: reads for a turn and for the tool, and the records of what was done in Telegram.
 *
 * Key constructs:
 * - Telegram has one switch for the whole bot, so every private chat keeps its own mark here. A chat that never asked for
 *   topics has no row and behaves as before.
 * - A topic is removed by a mark: old records of the history still carry its number.
 */
import type { Pool, PoolClient } from "pg";

import { database } from "../database.js";

export interface PrivateTopic {
  readonly brief: string | null;
  readonly createdAt: Date;
  readonly id: string;
  readonly messageThreadId: string;
  readonly title: string;
}

export interface PrivateTopicChat {
  readonly familyId: string;
  readonly telegramChatId: string;
  readonly userId: string;
}

type Queryable = Pool | PoolClient;

interface TopicRow { brief: string | null; created_at: Date; id: string; message_thread_id: string; title: string }

const TOPIC_COLUMNS = "id::text, message_thread_id::text, title, brief, created_at";

function topic(row: TopicRow): PrivateTopic {
  return { brief: row.brief, createdAt: row.created_at, id: row.id, messageThreadId: row.message_thread_id, title: row.title };
}

export const privateTopicRepository = {
  async isEnabled(telegramChatId: string, client: Queryable = database()): Promise<boolean> {
    const { rows } = await client.query<{ enabled: boolean }>("SELECT enabled FROM private_topic_chats WHERE telegram_chat_id = $1", [telegramChatId]);
    return rows[0]?.enabled === true;
  },

  async findByThread(telegramChatId: string, messageThreadId: string): Promise<PrivateTopic | null> {
    const { rows } = await database().query<TopicRow>(
      `SELECT ${TOPIC_COLUMNS} FROM private_chat_topics WHERE telegram_chat_id = $1 AND message_thread_id = $2::bigint AND deleted_at IS NULL`,
      [telegramChatId, messageThreadId],
    );
    return rows[0] === undefined ? null : topic(rows[0]);
  },

  async list(telegramChatId: string, client: Queryable = database()): Promise<PrivateTopic[]> {
    const { rows } = await client.query<TopicRow>(
      `SELECT ${TOPIC_COLUMNS} FROM private_chat_topics WHERE telegram_chat_id = $1 AND deleted_at IS NULL ORDER BY created_at, id`,
      [telegramChatId],
    );
    return rows.map(topic);
  },

  async setEnabled(client: Queryable, chat: PrivateTopicChat, enabled: boolean): Promise<void> {
    await client.query(
      `INSERT INTO private_topic_chats (telegram_chat_id, family_id, user_id, enabled) VALUES ($1, $2, $3, $4)
       ON CONFLICT (telegram_chat_id) DO UPDATE SET family_id = excluded.family_id, user_id = excluded.user_id, enabled = excluded.enabled, updated_at = now()`,
      [chat.telegramChatId, chat.familyId, chat.userId, enabled],
    );
  },

  /** Whether any chat needs the mode of the whole bot. A person who lost access needs nothing (#642). */
  async anyEnabled(client: Queryable): Promise<boolean> {
    const { rows } = await client.query<{ needed: boolean }>(`SELECT EXISTS (SELECT 1 FROM private_topic_chats chat
         JOIN family_memberships membership ON membership.family_id = chat.family_id AND membership.user_id = chat.user_id
        WHERE chat.enabled
          AND NOT EXISTS (SELECT 1 FROM guest_accounts guest WHERE guest.user_id = chat.user_id AND guest.status = 'revoked')) AS needed`);
    return rows[0]!.needed;
  },

  async add(client: Queryable, telegramChatId: string, created: { brief: string | null; messageThreadId: string; title: string }): Promise<PrivateTopic> {
    const { rows } = await client.query<TopicRow>(
      `INSERT INTO private_chat_topics (telegram_chat_id, message_thread_id, title, brief) VALUES ($1, $2::bigint, $3, $4) RETURNING ${TOPIC_COLUMNS}`,
      [telegramChatId, created.messageThreadId, created.title, created.brief],
    );
    return topic(rows[0]!);
  },

  async rename(topicId: string, title: string, client: Queryable): Promise<void> {
    await client.query("UPDATE private_chat_topics SET title = $2 WHERE id = $1", [topicId, title]);
  },

  async markDeleted(client: Queryable, topicId: string): Promise<void> {
    await client.query("UPDATE private_chat_topics SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL", [topicId]);
  },
};
