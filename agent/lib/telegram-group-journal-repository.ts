/**
 * PostgreSQL unified Telegram group timeline repository.
 *
 * Exports:
 * - `TelegramGroupJournalRepository`: inbound, agent-delivery, context, and search contract.
 * - `telegramGroupJournalRepository`: monotonic timeline with chunk aliases and retention.
 */
import type { TelegramMessage } from "../runtime/telegram/inbound.js";

import { TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES } from "../config.js";
import { searchGroupHistory } from "./group-history-search/group-history-search.js";
import { database } from "./database.js";
import {
  nextTelegramGroupSequence,
  recordTelegramAgentResponse,
  type RecordTelegramAgentResponseInput,
} from "./telegram-agent-timeline-repository.js";
import { REPLY_ANCESTRY_DEPTH, type TelegramGroupJournalEntry } from "./telegram-group-journal-context.js";
import {
  projectTimelineRow,
  TIMELINE_COLUMNS,
  validateTimelinePage,
  type TimelinePageInput,
  type TimelineRow,
} from "./telegram-group-journal-rows.js";
import {
  lockTelegramGroupJournal,
  pruneTelegramGroupJournal,
  requireTelegramPositiveBigint,
  telegramForumTopicId,
  telegramMessageContent,
  telegramMessageKind,
  telegramMessageSentAt,
} from "./telegram-group-message-storage.js";
import type {
  TelegramInboundActor,
  TelegramTimelineActorKind,
} from "./telegram-inbound-actor.js";

export interface TimelineRecordResult {
  entryId: string;
  replyToAgent: boolean;
  replyTargetUnavailable: boolean;
  replyToSequenceId: string | null;
  sequenceId: string;
  status: "duplicate" | "inserted";
}

export interface TelegramGroupJournalRepository {
  listIncremental(input: {
    afterSequence: string;
    anchorEntryId: string;
    applicationSessionId: string;
    beforeSequence: string;
    groupId: string;
    limit: number;
    messageThreadId: string | null;
  }): Promise<{ entries: TelegramGroupJournalEntry[]; omittedBeforeSequence: string | null }>;
  listRecent(input: TimelinePageInput): Promise<TelegramGroupJournalEntry[]>;
  record(
    groupId: string,
    message: TelegramMessage,
    actor: TelegramInboundActor,
  ): Promise<TimelineRecordResult>;
  recordAgentResponse(input: RecordTelegramAgentResponseInput): Promise<{ entryId: string; sequenceId: string }>;
  search: typeof searchGroupHistory;
}

/**
 * The answers above the message a turn replies to, up to `REPLY_ANCESTRY_DEPTH` over its target. The
 * target is step 1; steps past `NEAR_ANCESTRY_STEPS` are far.
 */
const NEAR_ANCESTRY_STEPS = 3;

function anchorChain(anchorParameter: string): string {
  return `chain(id, parent_id, step) AS (
       SELECT parent.id, parent.reply_to_entry_id, 1
         FROM telegram_group_messages anchor
         JOIN telegram_group_messages parent ON parent.id = anchor.reply_to_entry_id
        WHERE anchor.id = ${anchorParameter}::uuid AND anchor.group_id = $1 AND parent.group_id = $1
          AND parent.message_thread_id IS NOT DISTINCT FROM $2::bigint
       UNION ALL
       SELECT parent.id, parent.reply_to_entry_id, chain.step + 1
         FROM chain
         JOIN telegram_group_messages parent ON parent.id = chain.parent_id
        WHERE chain.step <= ${REPLY_ANCESTRY_DEPTH} AND parent.group_id = $1
          AND parent.message_thread_id IS NOT DISTINCT FROM $2::bigint
     )`;
}

async function listRows(input: TimelinePageInput): Promise<TelegramGroupJournalEntry[]> {
  validateTimelinePage(input, TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES);
  // Ancestors of the recent messages are bounded to two reply edges and may cross the recent window;
  // the message this turn answers has a longer chain of its own.
  const result = await database().query<TimelineRow>(
    `WITH RECURSIVE recent AS (
       SELECT id FROM telegram_group_messages
       WHERE group_id = $1
         AND message_thread_id IS NOT DISTINCT FROM $2::bigint
         AND ($3::bigint IS NULL OR sequence_id < $3)
       ORDER BY sequence_id DESC LIMIT $4
     ), ancestry(id, depth) AS (
       SELECT id, 0 FROM recent
       UNION
       SELECT parent.id, ancestry.depth + 1
       FROM ancestry
        JOIN telegram_group_messages child ON child.id = ancestry.id
        JOIN telegram_group_messages parent ON parent.id = child.reply_to_entry_id
        WHERE ancestry.depth < 2
          AND parent.group_id = $1
          AND parent.message_thread_id IS NOT DISTINCT FROM $2::bigint
     ), ${anchorChain("$5")}
     SELECT ${TIMELINE_COLUMNS}
     FROM telegram_group_messages message
     WHERE message.id IN (SELECT id FROM ancestry UNION ALL SELECT id FROM chain)
       AND ($5::uuid IS NULL OR message.id <> $5)
     ORDER BY message.sequence_id`,
    [input.groupId, input.messageThreadId, input.beforeSequence, input.limit, input.anchorEntryId],
  );
  return result.rows.map(projectTimelineRow);
}

export const telegramGroupJournalRepository: TelegramGroupJournalRepository = {
  async listIncremental(input) {
    validateTimelinePage({
      anchorEntryId: null,
      beforeSequence: input.beforeSequence,
      groupId: input.groupId,
      limit: input.limit,
      messageThreadId: input.messageThreadId,
    }, TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES);
    requireTelegramPositiveBigint(input.afterSequence, "after_sequence");
    if (BigInt(input.afterSequence) >= BigInt(input.beforeSequence)) {
      throw new Error(
        "AGENT_TELEGRAM_TIMELINE_RANGE_INVALID: Начало диапазона истории должно предшествовать его окончанию",
      );
    }
    const result = await database().query<TimelineRow>(
      `WITH RECURSIVE eligible AS (
         SELECT message.id, message.sequence_id, count(*) OVER () AS total_count
           FROM telegram_group_messages message
          WHERE message.group_id = $1
            AND message.message_thread_id IS NOT DISTINCT FROM $2::bigint
            AND message.sequence_id > $3::bigint
            AND message.sequence_id < $4::bigint
            AND message.application_session_id IS DISTINCT FROM $5::uuid
          ORDER BY message.sequence_id DESC
          LIMIT $6
        ), ancestry(id, depth) AS (
          SELECT id, 0 FROM eligible
          UNION
          SELECT parent.id, ancestry.depth + 1
           FROM ancestry
           JOIN telegram_group_messages child ON child.id = ancestry.id
           JOIN telegram_group_messages parent ON parent.id = child.reply_to_entry_id
          WHERE ancestry.depth < 2
            AND parent.group_id = $1
            AND parent.message_thread_id IS NOT DISTINCT FROM $2::bigint
       ), ${anchorChain("$7")}
       SELECT ${TIMELINE_COLUMNS},
              (SELECT max(total_count)::text FROM eligible) AS total_count,
              (SELECT count(*)::text FROM eligible) AS selected_count,
              (SELECT min(sequence_id)::text FROM eligible) AS selected_boundary
         FROM telegram_group_messages message
         -- One list, not conditions joined by OR: those make PostgreSQL read the whole table every turn.
         WHERE message.id IN (
             SELECT id FROM ancestry
             UNION ALL
             -- What this session wrote itself is in its history already: a far answer is not repeated.
             SELECT chain.id FROM chain JOIN telegram_group_messages link ON link.id = chain.id
              WHERE chain.step <= ${NEAR_ANCESTRY_STEPS} OR link.application_session_id IS DISTINCT FROM $5::uuid)
           AND message.id <> $7::uuid
         ORDER BY message.sequence_id`,
      [input.groupId, input.messageThreadId, input.afterSequence, input.beforeSequence,
        input.applicationSessionId, input.limit, input.anchorEntryId],
    );
    const totalCount = Number(result.rows[0]?.total_count ?? 0);
    const selectedCount = Number(result.rows[0]?.selected_count ?? 0);
    return {
      entries: result.rows.map(projectTimelineRow),
      omittedBeforeSequence: totalCount > selectedCount
        ? result.rows[0]?.selected_boundary ?? input.beforeSequence
        : null,
    };
  },

  async record(groupId, message, actor) {
    const messageId = requireTelegramPositiveBigint(message.messageId, "message_id");
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await lockTelegramGroupJournal(client, groupId);
      const duplicate = await client.query<{
        entry_id: string;
        reply_to_entry_id: string | null;
        reply_to_message_id: string | null;
        reply_to_sequence_id: string | null;
        sequence_id: string;
      }>(
        `SELECT alias.entry_id, message.sequence_id::text,
                message.reply_to_entry_id::text, message.reply_to_message_id::text,
                message.reply_to_sequence_id::text
         FROM telegram_group_message_ids alias
         JOIN telegram_group_messages message ON message.id = alias.entry_id
         WHERE alias.group_id = $1 AND alias.telegram_message_id = $2`,
        [groupId, messageId],
      );
      if (duplicate.rows[0]) {
        await client.query("COMMIT");
        return {
          entryId: duplicate.rows[0].entry_id,
          replyToAgent: false,
          replyTargetUnavailable: duplicate.rows[0].reply_to_message_id !== null &&
            duplicate.rows[0].reply_to_entry_id === null,
          replyToSequenceId: duplicate.rows[0].reply_to_entry_id === null
            ? null
            : duplicate.rows[0].reply_to_sequence_id,
          sequenceId: duplicate.rows[0].sequence_id,
          status: "duplicate",
        };
      }
      const sequenceId = await nextTelegramGroupSequence(client, groupId);
      const replyId = message.replyToMessage
        ? requireTelegramPositiveBigint(message.replyToMessage.messageId, "reply_to_message_id")
        : null;
      const replyTarget = replyId === null
        ? null
        : (await client.query<{
          actor_kind: TelegramTimelineActorKind;
          entry_id: string;
          sequence_id: string;
        }>(
          `SELECT alias.entry_id, target.actor_kind, target.sequence_id::text
           FROM telegram_group_message_ids alias
           JOIN telegram_group_messages target ON target.id = alias.entry_id
           WHERE alias.group_id = $1 AND alias.telegram_message_id = $2`,
          [groupId, replyId],
        )).rows[0] ?? null;
      const inserted = await client.query<{ id: string }>(
         `INSERT INTO telegram_group_messages
           (group_id, sequence_id, actor_kind, actor_id, telegram_message_id,
             message_thread_id, telegram_user_id, telegram_sender_chat_id, sender_username,
             sender_display_name, sender_is_bot, message_kind, content_text,
             reply_to_message_id, reply_to_entry_id, reply_to_sequence_id, sent_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
          RETURNING id`,
        [groupId, sequenceId, actor.timelineKind, actor.actorId, messageId,
          telegramForumTopicId(message),
          actor.kind === "telegram_channel" ? null : actor.id,
          actor.kind === "telegram_channel" ? actor.id : null, actor.username, actor.displayName,
          actor.kind === "telegram_bot",
          telegramMessageKind(message), telegramMessageContent(message), replyId,
          replyTarget?.entry_id ?? null, replyTarget?.sequence_id ?? null,
          telegramMessageSentAt(message)],
      );
      const entryId = inserted.rows[0]!.id;
      await client.query(
        "INSERT INTO telegram_group_message_ids (group_id, telegram_message_id, entry_id) VALUES ($1, $2, $3)",
        [groupId, messageId, entryId],
      );
      await pruneTelegramGroupJournal(client, groupId);
      // Pruning can remove an old target in this transaction; only retained targets are model-visible.
      const retainedReplyTarget = replyTarget === null
        ? null
        : (await client.query<{ id: string }>(
            "SELECT id FROM telegram_group_messages WHERE id = $1 AND group_id = $2",
            [replyTarget.entry_id, groupId],
          )).rows[0] ?? null;
      await client.query("COMMIT");
      return {
        entryId,
        replyToAgent: replyTarget?.actor_kind === "agent_self",
        replyTargetUnavailable: replyId !== null && retainedReplyTarget === null,
        replyToSequenceId: retainedReplyTarget === null ? null : replyTarget?.sequence_id ?? null,
        sequenceId,
        status: "inserted",
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  recordAgentResponse: recordTelegramAgentResponse,

  listRecent: listRows,

  search: searchGroupHistory,
};
