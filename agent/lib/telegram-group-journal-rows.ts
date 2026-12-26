/**
 * Rows of the Telegram group timeline as every reader of it selects and projects them.
 *
 * Exports:
 * - `TimelinePageInput`, `validateTimelinePage`: the bounds of one page, checked before any query.
 * - `TimelineRow`, `TIMELINE_COLUMNS`, `projectTimelineRow`: the columns of a record and its entry.
 */
import type {
  TelegramGroupAttachmentSummary,
  TelegramGroupJournalEntry,
} from "./telegram-group-journal-context.js";
import { requireTelegramPositiveBigint } from "./telegram-group-message-storage.js";
import type { TelegramTimelineActorKind } from "./telegram-inbound-actor.js";

export interface TimelinePageInput {
  anchorEntryId: string | null;
  beforeSequence: string | null;
  groupId: string;
  limit: number;
  messageThreadId: string | null;
}

export interface TimelineRow {
  actor_id: string;
  actor_kind: TelegramTimelineActorKind;
  attachment_file_name: string | null;
  attachment_kind: "animation" | "document" | "photo" | null;
  attachment_media_type: string | null;
  attachment_size: string | null;
  content_text: string | null;
  id: string;
  message_kind: string;
  message_thread_id: string | null;
  reply_to_message_id: string | null;
  reply_to_sequence_id: string | null;
  sender_display_name: string | null;
  sender_is_bot: boolean;
  sender_username: string | null;
  sent_at: Date;
  sequence_id: string;
  telegram_message_id: string;
  telegram_sender_chat_id: string | null;
  telegram_user_id: string | null;
  selected_boundary?: string;
  selected_count?: string;
  total_count?: string;
}

export const TIMELINE_COLUMNS = `message.id, message.sequence_id::text, message.actor_kind,
  message.actor_id, message.telegram_message_id::text, message.message_thread_id::text,
  message.telegram_user_id, message.telegram_sender_chat_id,
  message.sender_username, message.sender_display_name,
  message.sender_is_bot, message.message_kind, message.content_text,
  message.reply_to_message_id::text, message.reply_to_sequence_id::text,
  message.sent_at, message.attachment_file_name, message.attachment_media_type,
  message.attachment_size::text, message.attachment_kind`;

function attachment(row: TimelineRow): TelegramGroupAttachmentSummary | undefined {
  if (row.attachment_kind === null) return undefined;
  return {
    attachmentId: row.id,
    ...(row.attachment_file_name === null ? {} : { fileName: row.attachment_file_name }),
    kind: row.attachment_kind,
    ...(row.attachment_media_type === null ? {} : { mediaType: row.attachment_media_type }),
    ...(row.attachment_size === null ? {} : { size: Number(row.attachment_size) }),
  };
}

export function projectTimelineRow(row: TimelineRow): TelegramGroupJournalEntry {
  const summary = attachment(row);
  return {
    ...(summary === undefined ? {} : { attachment: summary }),
    actorId: row.actor_id,
    actorKind: row.actor_kind,
    contentText: row.content_text,
    entryId: row.id,
    messageKind: row.message_kind,
    messageThreadId: row.message_thread_id,
    replyToMessageId: row.reply_to_message_id,
    replyToSequenceId: row.reply_to_sequence_id,
    senderDisplayName: row.sender_display_name,
    senderIsBot: row.sender_is_bot,
    senderUsername: row.sender_username,
    sentAt: row.sent_at.toISOString(),
    sequenceId: row.sequence_id,
    telegramMessageId: row.telegram_message_id,
    telegramSenderChatId: row.telegram_sender_chat_id,
    telegramUserId: row.telegram_user_id,
  };
}

export function validateTimelinePage(input: TimelinePageInput, maxLimit: number): void {
  if (!Number.isSafeInteger(input.limit) || input.limit <= 0 || input.limit > maxLimit) {
    throw new Error(
      `AGENT_TELEGRAM_TIMELINE_LIMIT_INVALID: Лимит истории должен быть целым числом от 1 до ${maxLimit}`,
    );
  }
  if (input.beforeSequence !== null) requireTelegramPositiveBigint(input.beforeSequence, "before_sequence");
  if (input.messageThreadId !== null) requireTelegramPositiveBigint(input.messageThreadId, "message_thread_id");
}
