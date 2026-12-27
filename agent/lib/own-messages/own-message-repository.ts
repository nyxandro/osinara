/**
 * The agent's own messages of one chat as they can be corrected or deleted (#641).
 *
 * Exports:
 * - `OwnMessageChoice`: how a message is named: by its record number, the last one, or the one the
 *   current message answers.
 * - `OwnMessage`, `OwnMessageRecord`: a found message and where its text is kept; `RecentOwnMessage`: one of a list.
 * - `DELETED_OWN_MESSAGE_TEXT`: what the history shows in place of a deleted message.
 * - `ownMessageRepository`: finds a message, lists the recent ones and records what became of a message.
 *
 * Key constructs:
 * - The chat comes from the verified context: a number is looked up only in this conversation.
 * - A scenario's or a reminder's message in a private chat is not in the conversation's journal, only among the
 *   proactive deliveries: it may well be the last message a person sees, and they name it by answering it.
 *   Only the first Telegram message of such a delivery is known, so the caller must know that it was one.
 * - In a group such a message is in both places, and both are changed: the agent reads either.
 * - A deleted message keeps its place in the history, without its words and without Telegram messages:
 *   nothing can link to it, forward it or take it for the last one.
 */
import { database } from "../database.js";

export const DELETED_OWN_MESSAGE_TEXT = "[сообщение удалено агентом]";
const RECENT_RECORDS_MAX = 2_000;

export type OwnMessageChoice = { readonly kind: "last" } | { readonly kind: "number"; readonly number: string } | { readonly kind: "replied" };
export type OwnMessageRecord = { readonly id: string; readonly kind: "journal" | "proactive" };

export interface OwnMessage {
  /** Whom the message answered; null for one that answered nobody. */
  readonly addresseeTelegramUserId: string | null;
  readonly contentText: string;
  readonly number: string | null;
  /** False for a message of a participant: found, but not the agent's to change. */
  readonly own: boolean;
  readonly record: OwnMessageRecord;
  readonly telegramMessageIds: readonly string[];
}

export type RecentOwnMessage = Pick<OwnMessage, "addresseeTelegramUserId" | "contentText"> & { readonly number: string };

interface JournalRow {
  actor_kind: string;
  addressee: string | null;
  content_text: string | null;
  id: string;
  message_ids: string[] | null;
  sent_at: Date;
  sequence_id: string;
}

interface DeliveryRow {
  content_text: string;
  id: string;
  telegram_message_id: string;
}

function deliveredMessage(row: DeliveryRow): OwnMessage {
  return {
    addresseeTelegramUserId: null, contentText: row.content_text, number: null, own: true,
    record: { id: row.id, kind: "proactive" }, telegramMessageIds: [row.telegram_message_id],
  };
}

const JOURNAL_COLUMNS = `message.id, message.sequence_id::text, message.sent_at, message.actor_kind, message.content_text,
  answered.telegram_user_id AS addressee,
  (SELECT array_agg(alias.telegram_message_id::text ORDER BY alias.telegram_message_id)
     FROM telegram_group_message_ids alias WHERE alias.entry_id = message.id) AS message_ids`;
const JOURNAL_SOURCE = `telegram_group_messages message
  LEFT JOIN telegram_group_messages answered ON answered.id = message.reply_to_entry_id`;

function journalMessage(row: JournalRow | undefined): OwnMessage | null {
  // The agent's record without Telegram messages is a deleted one; a participant's is not the agent's anyway.
  if (row === undefined || (row.actor_kind === "agent_self" && row.message_ids === null)) return null;
  return {
    addresseeTelegramUserId: row.addressee,
    contentText: row.content_text ?? "",
    number: row.sequence_id,
    own: row.actor_kind === "agent_self",
    record: { id: row.id, kind: "journal" },
    telegramMessageIds: row.message_ids ?? [],
  };
}

async function repliedMessage(currentEntryId: string, telegramChatId: string): Promise<OwnMessage | null> {
  const replied = await database().query<JournalRow>(
    `SELECT ${JOURNAL_COLUMNS} FROM telegram_group_messages current_message
       JOIN ${JOURNAL_SOURCE} ON message.id = current_message.reply_to_entry_id
      WHERE current_message.id = $1`,
    [currentEntryId],
  );
  if (replied.rows[0] !== undefined) return journalMessage(replied.rows[0]);
  const delivered = await database().query<DeliveryRow>(
    `SELECT delivery.id::text, delivery.content_text, delivery.telegram_message_id::text
       FROM telegram_group_messages current_message
       JOIN proactive_deliveries delivery
         ON delivery.telegram_message_id = current_message.reply_to_message_id AND delivery.telegram_chat_id = $2
      WHERE current_message.id = $1 AND delivery.content_text <> $3`,
    [currentEntryId, telegramChatId, DELETED_OWN_MESSAGE_TEXT],
  );
  return delivered.rows[0] === undefined ? null : deliveredMessage(delivered.rows[0]);
}

/** The last message a person sees from the agent: its answer, or what a scenario or a reminder sent later. */
async function lastMessage(conversationId: string, forumTopicId: string | null, telegramChatId: string): Promise<OwnMessage | null> {
  const answer = (await database().query<JournalRow>(
    `SELECT ${JOURNAL_COLUMNS} FROM ${JOURNAL_SOURCE}
      WHERE message.conversation_id = $1 AND message.message_thread_id IS NOT DISTINCT FROM $2::bigint AND message.actor_kind = 'agent_self'
        AND EXISTS (SELECT 1 FROM telegram_group_message_ids alias WHERE alias.entry_id = message.id)
      ORDER BY message.sequence_id DESC LIMIT 1`,
    [conversationId, forumTopicId],
  )).rows[0];
  // A group's journal holds a scenario's message itself, but not what the server wrote on its own.
  const delivery = (await database().query<DeliveryRow>(
    `SELECT id::text, content_text, telegram_message_id::text FROM proactive_deliveries
      WHERE telegram_chat_id = $1 AND content_text <> $2 AND ($3::timestamptz IS NULL OR delivered_at > $3)
        AND message_thread_id IS NOT DISTINCT FROM $4::bigint
        AND NOT EXISTS (SELECT 1 FROM telegram_group_message_ids alias
                         WHERE alias.group_id = proactive_deliveries.group_id AND alias.telegram_message_id = proactive_deliveries.telegram_message_id)
      ORDER BY delivered_at DESC LIMIT 1`,
    [telegramChatId, DELETED_OWN_MESSAGE_TEXT, answer?.sent_at ?? null, forumTopicId],
  )).rows[0];
  return delivery === undefined ? journalMessage(answer) : deliveredMessage(delivery);
}

/** The same message as the proactive deliveries keep it, whichever record it was found by. */
async function recordDelivered(message: OwnMessage, telegramChatId: string, contentText: string): Promise<void> {
  await database().query(
    "UPDATE proactive_deliveries SET content_text = $3 WHERE telegram_chat_id = $1 AND telegram_message_id = ANY($2::bigint[])",
    [telegramChatId, message.telegramMessageIds, contentText],
  );
}

export const ownMessageRepository = {
  async find(input: {
    readonly conversationId: string;
    /** The message this turn answers. */
    readonly currentEntryId: string | null;
    readonly forumTopicId: string | null;
    readonly telegramChatId: string;
    readonly which: OwnMessageChoice;
  }): Promise<OwnMessage | null> {
    if (input.which.kind === "replied") {
      return input.currentEntryId === null ? null : await repliedMessage(input.currentEntryId, input.telegramChatId);
    }
    if (input.which.kind === "number") {
      return journalMessage((await database().query<JournalRow>(
        `SELECT ${JOURNAL_COLUMNS} FROM ${JOURNAL_SOURCE} WHERE message.conversation_id = $1 AND message.sequence_id = $2::bigint`,
        [input.conversationId, input.which.number],
      )).rows[0]);
    }
    return await lastMessage(input.conversationId, input.forumTopicId, input.telegramChatId);
  },

  /** The agent's answers of the chat that Telegram still lets it delete, the newest first; only the latest records are read. */
  async recent(conversationId: string): Promise<readonly RecentOwnMessage[]> {
    const { rows } = await database().query<{ addressee: string | null; content_text: string; sequence_id: string }>(
      `SELECT message.content_text, message.sequence_id::text, answered.telegram_user_id AS addressee
         FROM (SELECT id, actor_kind, content_text, reply_to_entry_id, sent_at, sequence_id FROM telegram_group_messages
                WHERE conversation_id = $1 ORDER BY sequence_id DESC LIMIT $2) message
         LEFT JOIN telegram_group_messages answered ON answered.id = message.reply_to_entry_id
        WHERE message.actor_kind = 'agent_self' AND message.sent_at > now() - interval '48 hours' AND message.content_text IS NOT NULL
          AND EXISTS (SELECT 1 FROM telegram_group_message_ids alias WHERE alias.entry_id = message.id)
        ORDER BY message.sequence_id DESC`,
      [conversationId, RECENT_RECORDS_MAX],
    );
    return rows.map((row) => ({ addresseeTelegramUserId: row.addressee, contentText: row.content_text, number: row.sequence_id }));
  },

  async recordEdit(message: OwnMessage, telegramChatId: string, contentText: string): Promise<void> {
    if (message.record.kind === "journal") {
      await database().query("UPDATE telegram_group_messages SET content_text = $2 WHERE id = $1::uuid", [message.record.id, contentText]);
    }
    await recordDelivered(message, telegramChatId, contentText);
  },

  async recordDeletion(message: OwnMessage, telegramChatId: string): Promise<void> {
    if (message.record.kind === "journal") {
      // One statement: a record whose words are gone never keeps a link to a message that is not there.
      await database().query(
        `WITH unlinked AS (DELETE FROM telegram_group_message_ids WHERE entry_id = $1::uuid)
         UPDATE telegram_group_messages
            SET content_text = $2, attachment_kind = NULL, attachment_file_id = NULL, attachment_file_unique_id = NULL,
                attachment_file_name = NULL, attachment_media_type = NULL, attachment_size = NULL, attachment_source_message_id = NULL
          WHERE id = $1::uuid`,
        [message.record.id, DELETED_OWN_MESSAGE_TEXT],
      );
    }
    await recordDelivered(message, telegramChatId, DELETED_OWN_MESSAGE_TEXT);
  },
};
