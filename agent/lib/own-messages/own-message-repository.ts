/**
 * The agent's own messages of one chat as they can be corrected or deleted (#641).
 *
 * Exports:
 * - `OwnMessageChoice`: how a message is named: by its record number, the last one, or the one the
 *   current message answers.
 * - `OwnMessage`, `OwnMessageRecord`: a found message and where its text is kept.
 * - `DELETED_OWN_MESSAGE_TEXT`: what the history shows in place of a deleted message.
 * - `ownMessageRepository`: finds a message and records what became of it.
 *
 * Key constructs:
 * - The chat comes from the verified context: a number is looked up only in this conversation.
 * - A scenario's or a reminder's message in a private chat is not in the conversation's journal, only among the
 *   proactive deliveries; a person names it by answering it. Only the first Telegram message of such a
 *   delivery is known, so the caller must know that it was one.
 * - A deleted message keeps its place in the history, without its words and without Telegram messages:
 *   nothing can link to it, forward it or take it for the last one.
 */
import { database } from "../database.js";

export const DELETED_OWN_MESSAGE_TEXT = "[сообщение удалено агентом]";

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

interface JournalRow {
  actor_kind: string;
  addressee: string | null;
  content_text: string | null;
  id: string;
  message_ids: string[] | null;
  sequence_id: string;
}

const JOURNAL_COLUMNS = `message.id, message.sequence_id::text, message.actor_kind, message.content_text,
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
  const delivered = await database().query<{ content_text: string; id: string; telegram_message_id: string }>(
    `SELECT delivery.id::text, delivery.content_text, delivery.telegram_message_id::text
       FROM telegram_group_messages current_message
       JOIN proactive_deliveries delivery
         ON delivery.telegram_message_id = current_message.reply_to_message_id AND delivery.telegram_chat_id = $2
      WHERE current_message.id = $1`,
    [currentEntryId, telegramChatId],
  );
  const row = delivered.rows[0];
  return row === undefined ? null : {
    addresseeTelegramUserId: null, contentText: row.content_text, number: null, own: true,
    record: { id: row.id, kind: "proactive" }, telegramMessageIds: [row.telegram_message_id],
  };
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
    return journalMessage((await database().query<JournalRow>(
      `SELECT ${JOURNAL_COLUMNS} FROM ${JOURNAL_SOURCE}
        WHERE message.conversation_id = $1 AND message.message_thread_id IS NOT DISTINCT FROM $2::bigint AND message.actor_kind = 'agent_self'
          AND EXISTS (SELECT 1 FROM telegram_group_message_ids alias WHERE alias.entry_id = message.id)
        ORDER BY message.sequence_id DESC LIMIT 1`,
      [input.conversationId, input.forumTopicId],
    )).rows[0]);
  },

  async recordEdit(record: OwnMessageRecord, contentText: string): Promise<void> {
    await database().query(
      record.kind === "journal"
        ? "UPDATE telegram_group_messages SET content_text = $2 WHERE id = $1::uuid"
        : "UPDATE proactive_deliveries SET content_text = $2 WHERE id = $1::bigint",
      [record.id, contentText],
    );
  },

  async recordDeletion(record: OwnMessageRecord): Promise<void> {
    if (record.kind === "proactive") {
      await database().query("UPDATE proactive_deliveries SET content_text = $2 WHERE id = $1::bigint", [record.id, DELETED_OWN_MESSAGE_TEXT]);
      return;
    }
    // One statement: a record whose words are gone never keeps a link to a message that is not there.
    await database().query(
      `WITH unlinked AS (DELETE FROM telegram_group_message_ids WHERE entry_id = $1::uuid)
       UPDATE telegram_group_messages
          SET content_text = $2, attachment_kind = NULL, attachment_file_id = NULL, attachment_file_unique_id = NULL,
              attachment_file_name = NULL, attachment_media_type = NULL, attachment_size = NULL, attachment_source_message_id = NULL
        WHERE id = $1::uuid`,
      [record.id, DELETED_OWN_MESSAGE_TEXT],
    );
  },
};
