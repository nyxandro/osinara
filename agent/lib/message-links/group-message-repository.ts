/**
 * Messages of one group by the record numbers the model sees.
 *
 * Exports:
 * - `GroupMessage`: a stored message with every Telegram message it went out or came in as.
 * - `groupMessageRepository`: finds messages of one group by number.
 *
 * Key constructs:
 * - The group comes from the caller's verified context, never from the model, and a number is unique
 *   only inside one group: the same number elsewhere is never reached.
 * - A long answer of the agent is one record and several Telegram messages, in sending order.
 * - A record without a message in Telegram, such as a tapped button, which the journal keeps under a
 *   number of its own, can be neither linked nor forwarded, so it is not found.
 */
import { database } from "../database.js";
import type { TelegramTimelineActorKind } from "../telegram-inbound-actor.js";

/** Telegram numbers the messages of a chat with 32-bit integers. */
const TELEGRAM_MESSAGE_ID_MAX = 2 ** 31 - 1;

export interface GroupMessage {
  readonly actorKind: TelegramTimelineActorKind;
  readonly contentText: string | null;
  readonly entryId: string;
  /** The forum topic of the message; null outside topics. */
  readonly messageThreadId: string | null;
  readonly senderDisplayName: string | null;
  readonly senderUsername: string | null;
  readonly sentAt: string;
  readonly telegramMessageIds: readonly string[];
}

export const groupMessageRepository = {
  /** A number the group's journal does not hold is absent from the result. */
  async find(groupId: string, numbers: readonly string[]): Promise<ReadonlyMap<string, GroupMessage>> {
    if (numbers.length === 0) return new Map();
    const result = await database().query<{
      actor_kind: TelegramTimelineActorKind;
      content_text: string | null;
      id: string;
      message_ids: string[] | null;
      message_thread_id: string | null;
      sender_display_name: string | null;
      sender_username: string | null;
      sent_at: Date;
      sequence_id: string;
    }>(
      `SELECT message.id, message.sequence_id::text, message.actor_kind, message.content_text,
              message.message_thread_id::text, message.sender_display_name, message.sender_username, message.sent_at,
              (SELECT array_agg(alias.telegram_message_id::text ORDER BY alias.telegram_message_id)
                 FROM telegram_group_message_ids alias
                WHERE alias.entry_id = message.id AND alias.telegram_message_id <= $3) AS message_ids
         FROM telegram_group_messages message
        WHERE message.group_id = $1 AND message.sequence_id = ANY($2::bigint[])`,
      [groupId, [...new Set(numbers)], TELEGRAM_MESSAGE_ID_MAX],
    );
    return new Map(result.rows.flatMap((row) => row.message_ids === null ? [] : [[row.sequence_id, {
      actorKind: row.actor_kind,
      contentText: row.content_text,
      entryId: row.id,
      messageThreadId: row.message_thread_id,
      senderDisplayName: row.sender_display_name,
      senderUsername: row.sender_username,
      sentAt: row.sent_at.toISOString(),
      telegramMessageIds: row.message_ids,
    }] as const]));
  },
};
