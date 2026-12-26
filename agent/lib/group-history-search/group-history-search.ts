/**
 * Search over the stored history of one group.
 *
 * Exports:
 * - `TelegramGroupHistorySearchInput`: bounded model-history query after trusted authorization.
 * - `searchGroupHistory`: one page of matching records, their full number and, for a discussion,
 *   the record it began with.
 *
 * Key constructs:
 * - `total` counts every record the filters match, whatever page is shown: a page alone cannot answer
 *   "how many times", and a model left without the number makes one up.
 * - A discussion is the whole tree of answers that grew from one message. The model names any record
 *   of it; the answers above lead to the first one, and everything under that belongs to it.
 */
import { AppError } from "../app-error.js";
import { database } from "../database.js";
import type { TelegramGroupJournalEntry } from "../telegram-group-journal-context.js";
import {
  projectTimelineRow,
  TIMELINE_COLUMNS,
  validateTimelinePage,
  type TimelinePageInput,
  type TimelineRow,
} from "../telegram-group-journal-rows.js";
import { requireTelegramPositiveBigint } from "../telegram-group-message-storage.js";
import { historyQueryTerms, historyTextClause } from "./history-query-terms.js";

const HISTORY_MAX_LIMIT = 100;

export interface TelegramGroupHistorySearchInput extends TimelinePageInput {
  allTopics?: boolean;
  from?: Date | null;
  participant?: string | null;
  query?: string | null;
  sequenceFrom?: string | null;
  sequenceTo?: string | null;
  /** Any record of a discussion: only that discussion is searched. */
  threadOf?: string | null;
  to?: Date | null;
}

export interface TelegramGroupHistoryPage {
  entries: TelegramGroupJournalEntry[];
  nextBeforeSequence: string | null;
  /** The record a discussion began with; present only for `threadOf`. */
  threadRoot?: string;
  total: number;
}

interface HistoryFilter {
  readonly condition: string;
  readonly parameters: unknown[];
  /** The recursive query the condition reads the discussion from, or nothing. */
  readonly prelude: string;
}

/** The first message of the discussion a record belongs to, as far up as the journal still holds it. */
async function discussionRoot(groupId: string, number: string): Promise<{ id: string; sequenceId: string }> {
  requireTelegramPositiveBigint(number, "thread_of");
  const result = await database().query<{ id: string; sequence_id: string }>(
    `WITH RECURSIVE above AS (
       SELECT id, sequence_id, reply_to_entry_id, 0 AS step FROM telegram_group_messages
        WHERE group_id = $1 AND sequence_id = $2::bigint
       UNION ALL
       SELECT parent.id, parent.sequence_id, parent.reply_to_entry_id, above.step + 1
         FROM above JOIN telegram_group_messages parent
           ON parent.id = above.reply_to_entry_id AND parent.group_id = $1
     )
     SELECT id, sequence_id::text FROM above ORDER BY step DESC LIMIT 1`,
    [groupId, number],
  );
  const root = result.rows[0];
  if (root === undefined) {
    throw new AppError(
      "AGENT_GROUP_HISTORY_MESSAGE_NOT_FOUND",
      `В истории этой группы нет записи #${number}. Возьмите номер из ленты или из ответа list_group_history`,
    );
  }
  return { id: root.id, sequenceId: root.sequence_id };
}

function historyFilter(input: TelegramGroupHistorySearchInput, rootId: string | null): HistoryFilter {
  const parameters: unknown[] = [input.groupId];
  const conditions = ["message.group_id = $1"];
  const add = (condition: (placeholder: string) => string, value: unknown) => {
    conditions.push(condition(`$${parameters.push(value)}`));
  };
  if (input.allTopics !== true) add((value) => `message.message_thread_id IS NOT DISTINCT FROM ${value}::bigint`, input.messageThreadId);
  if (input.sequenceFrom) add((value) => `message.sequence_id >= ${value}::bigint`, input.sequenceFrom);
  if (input.sequenceTo) add((value) => `message.sequence_id <= ${value}::bigint`, input.sequenceTo);
  if (input.from) add((value) => `message.sent_at >= ${value}::timestamptz`, input.from);
  if (input.to) add((value) => `message.sent_at <= ${value}::timestamptz`, input.to);
  if (input.participant) add((value) => `(message.actor_id = ${value} OR message.sender_username = ${value})`, input.participant);
  let prelude = "";
  if (rootId !== null) {
    add((value) => {
      prelude = `WITH RECURSIVE discussion(id) AS (
         SELECT ${value}::uuid
         UNION
         SELECT answer.id FROM discussion
           JOIN telegram_group_messages answer ON answer.reply_to_entry_id = discussion.id AND answer.group_id = $1
       )`;
      return "message.id IN (SELECT id FROM discussion)";
    }, rootId);
  }
  // A query with no letter or digit in it, such as «?», is still looked up as it was typed.
  const terms = input.query ? historyQueryTerms(input.query) : [];
  let text = "";
  if (terms.length > 0) {
    const clause = historyTextClause(terms, parameters.length + 1);
    parameters.push(...clause.parameters);
    text = clause.clause;
  } else if (input.query) {
    add((value) => `position(lower(${value}) in lower(coalesce(message.content_text, ''))) > 0`, input.query);
  }
  return { condition: `${conditions.join(" AND ")}${text}`, parameters, prelude };
}

export async function searchGroupHistory(input: TelegramGroupHistorySearchInput): Promise<TelegramGroupHistoryPage> {
  validateTimelinePage(input, HISTORY_MAX_LIMIT);
  for (const value of [input.sequenceFrom, input.sequenceTo]) {
    if (value) requireTelegramPositiveBigint(value, "sequence_range");
  }
  const root = input.threadOf ? await discussionRoot(input.groupId, input.threadOf) : null;
  const { condition, parameters, prelude } = historyFilter(input, root?.id ?? null);
  const cursor = parameters.length + 1;
  const [page, count] = await Promise.all([
    database().query<TimelineRow>(
      `${prelude}
       SELECT ${TIMELINE_COLUMNS} FROM telegram_group_messages message
        WHERE ${condition} AND ($${cursor}::bigint IS NULL OR message.sequence_id < $${cursor})
        ORDER BY message.sequence_id DESC LIMIT $${cursor + 1}`,
      [...parameters, input.beforeSequence, input.limit + 1],
    ),
    database().query<{ total: string }>(
      `${prelude} SELECT count(*)::text AS total FROM telegram_group_messages message WHERE ${condition}`,
      parameters,
    ),
  ]);
  const entries = page.rows.slice(0, input.limit).reverse().map(projectTimelineRow);
  return {
    entries,
    nextBeforeSequence: page.rows.length > input.limit ? entries[0]!.sequenceId : null,
    ...(root === null ? {} : { threadRoot: root.sequenceId }),
    total: Number(count.rows[0]!.total),
  };
}
