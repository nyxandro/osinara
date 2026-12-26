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
 * - Each message of the period is visited once, down from where its branch enters the period: climbing
 *   to the first message from every one of them costs its depth again and again, and a large group
 *   makes that seconds of the whole assistant's database.
 * - A message nobody answered is counted in its day and is no discussion: a summary still has to
 *   read the messages themselves for what was only said.
 * - Days are the chat's, like every date the model sees in the timeline.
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
  /** The chat's clock (`chatTimezone`); null while it is unknown, and the days are UTC then. */
  readonly timezone: string | null;
  readonly to: Date;
}): Promise<GroupHistoryTopics> {
  const period = [input.groupId, input.from, input.to];
  const client = await database().connect();
  try {
    await client.query("BEGIN READ ONLY");
    // PostgreSQL takes the recursion for a huge query and compiles it, which costs more than running it.
    await client.query("SET LOCAL jit = off");
    const days = await client.query<{ date: string; messages: string }>(
      `SELECT to_char(sent_at AT TIME ZONE $4, 'YYYY-MM-DD') AS date, count(*)::text AS messages
         FROM telegram_group_messages
        WHERE group_id = $1 AND sent_at >= $2 AND sent_at <= $3
        GROUP BY 1 ORDER BY 1`,
      [...period, input.timezone ?? "UTC"],
    );
    const topics = await client.query<TimelineRow & { last_at: Date; messages: string; participants: string }>(
      `WITH RECURSIVE period AS MATERIALIZED (
         SELECT id, reply_to_entry_id, actor_id, sent_at FROM telegram_group_messages
          WHERE group_id = $1 AND sent_at >= $2 AND sent_at <= $3
       ), tops AS MATERIALIZED (
         -- Where a branch enters the period: its first message there answers nothing or something older.
         SELECT period.* FROM period
           LEFT JOIN period older ON older.id = period.reply_to_entry_id
          WHERE older.id IS NULL
       ), climb(top, id, parent_id, step) AS (
         SELECT id, id, reply_to_entry_id, 0 FROM tops
         UNION ALL
         SELECT climb.top, parent.id, parent.reply_to_entry_id, climb.step + 1
           FROM climb CROSS JOIN LATERAL (
             SELECT message.id, message.reply_to_entry_id FROM telegram_group_messages message
              WHERE message.id = climb.parent_id AND message.group_id = $1 LIMIT 1
           ) parent
       ), roots AS MATERIALIZED (
         SELECT DISTINCT ON (top) top, id AS root FROM climb ORDER BY top, step DESC
       ), spread(root, id, actor_id, sent_at) AS (
         SELECT roots.root, tops.id, tops.actor_id, tops.sent_at FROM roots JOIN tops ON tops.id = roots.top
         UNION ALL
         SELECT spread.root, answer.id, answer.actor_id, answer.sent_at
           FROM spread CROSS JOIN LATERAL (
             SELECT message.id, message.actor_id, message.sent_at FROM telegram_group_messages message
              WHERE message.reply_to_entry_id = spread.id AND message.group_id = $1
                AND message.sent_at >= $2 AND message.sent_at <= $3
             OFFSET 0
           ) answer
       ), discussions AS (
         SELECT root, count(*) AS messages, count(DISTINCT actor_id) AS participants, max(sent_at) AS last_at
           FROM spread GROUP BY root HAVING count(*) > 1
          ORDER BY count(*) DESC, max(sent_at) DESC LIMIT $4
       )
       SELECT ${TIMELINE_COLUMNS}, discussions.messages::text, discussions.participants::text, discussions.last_at
         FROM discussions JOIN telegram_group_messages message ON message.id = discussions.root
        ORDER BY message.sequence_id`,
      [...period, input.limit],
    );
    await client.query("COMMIT");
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
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
