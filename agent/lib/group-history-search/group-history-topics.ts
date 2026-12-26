/**
 * What a group discussed in a period: its most answered discussions and its messages per day (#640).
 *
 * Exports:
 * - `GROUP_HISTORY_TOPICS_MAX_DAYS`: the longest period one summary reads.
 * - `GroupHistoryTopics`: days, the number of messages and the discussions.
 * - `listGroupHistoryTopics`: reads them for one verified group.
 *
 * Key constructs:
 * - A discussion is the tree of answers that grew from one message; it is weighed by its messages
 *   inside the period, and may have begun before it.
 * - A message nobody answered is counted in its day and is no discussion: a summary still has to
 *   read the messages themselves for what was only said.
 * - Days are UTC, like every date the model sees in the timeline.
 */
import { database } from "../database.js";
import type { TelegramGroupJournalEntry } from "../telegram-group-journal-context.js";
import { projectTimelineRow, TIMELINE_COLUMNS, type TimelineRow } from "../telegram-group-journal-rows.js";

export const GROUP_HISTORY_TOPICS_MAX_DAYS = 31;

export interface GroupHistoryTopics {
  readonly days: ReadonlyArray<{ readonly date: string; readonly messages: number }>;
  readonly messages: number;
  readonly topics: ReadonlyArray<{
    readonly lastAt: string;
    readonly messages: number;
    readonly participants: number;
    readonly start: TelegramGroupJournalEntry;
  }>;
}

export async function listGroupHistoryTopics(input: {
  readonly from: Date;
  readonly groupId: string;
  readonly limit: number;
  readonly to: Date;
}): Promise<GroupHistoryTopics> {
  const period = [input.groupId, input.from, input.to];
  const [days, topics] = await Promise.all([
    database().query<{ date: string; messages: string }>(
      `SELECT to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date, count(*)::text AS messages
         FROM telegram_group_messages
        WHERE group_id = $1 AND sent_at >= $2 AND sent_at <= $3
        GROUP BY 1 ORDER BY 1`,
      period,
    ),
    database().query<TimelineRow & { last_at: Date; messages: string; participants: string }>(
      `WITH RECURSIVE climb(leaf, actor_id, sent_at, id, parent_id, step) AS (
         SELECT id, actor_id, sent_at, id, reply_to_entry_id, 0 FROM telegram_group_messages
          WHERE group_id = $1 AND sent_at >= $2 AND sent_at <= $3
         UNION ALL
         SELECT climb.leaf, climb.actor_id, climb.sent_at, parent.id, parent.reply_to_entry_id, climb.step + 1
           FROM climb JOIN telegram_group_messages parent
             ON parent.id = climb.parent_id AND parent.group_id = $1
       ), rooted AS (
         SELECT DISTINCT ON (leaf) leaf, actor_id, sent_at, id AS root FROM climb ORDER BY leaf, step DESC
       ), discussions AS (
         SELECT root, count(*) AS messages, count(DISTINCT actor_id) AS participants, max(sent_at) AS last_at
           FROM rooted GROUP BY root HAVING count(*) > 1
          ORDER BY count(*) DESC, max(sent_at) DESC LIMIT $4
       )
       SELECT ${TIMELINE_COLUMNS}, discussions.messages::text, discussions.participants::text, discussions.last_at
         FROM discussions JOIN telegram_group_messages message ON message.id = discussions.root
        ORDER BY message.sequence_id`,
      [...period, input.limit],
    ),
  ]);
  return {
    days: days.rows.map((row) => ({ date: row.date, messages: Number(row.messages) })),
    messages: days.rows.reduce((sum, row) => sum + Number(row.messages), 0),
    topics: topics.rows.map((row) => ({
      lastAt: row.last_at.toISOString(),
      messages: Number(row.messages),
      participants: Number(row.participants),
      start: projectTimelineRow(row),
    })),
  };
}
