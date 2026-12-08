/**
 * The names a connector signs with on behalf of a group (#597).
 *
 * Exports:
 * - `CallerNames`: who wrote the message the turn answers and what the group is called now.
 * - `callerNames`: reads both live for the running turn.
 *
 * The author is the one the group's journal recorded for the turn's own message, so a model cannot name someone
 * else; a turn without such a message (a scenario, a private chat) has no author. The title is the group's
 * current one, so a renamed group signs with its new name. Outside a group both are absent.
 */
import type { SessionContext } from "../runtime/context.js";

import { database } from "./database.js";

export interface CallerNames {
  readonly author: { readonly displayName: string | null; readonly username: string | null } | null;
  readonly groupTitle: string | null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export async function callerNames(ctx: { readonly session: Pick<SessionContext["session"], "auth"> }): Promise<CallerNames> {
  const attributes = ctx.session.auth.current?.attributes;
  const groupId = text(attributes?.groupId);
  if (groupId === null) return { author: null, groupTitle: null };
  const entryId = text(attributes?.telegramTimelineEntryId);
  const result = await database().query<{ title: string; sender_display_name: string | null; sender_username: string | null; found: boolean }>(
    `SELECT telegram_group.title, message.sender_display_name, message.sender_username, message.id IS NOT NULL AS found
     FROM telegram_groups telegram_group
     LEFT JOIN telegram_group_messages message ON message.id = $2::uuid AND message.group_id = telegram_group.id
     WHERE telegram_group.id = $1`,
    [groupId, entryId],
  );
  const row = result.rows[0];
  if (!row) return { author: null, groupTitle: null };
  return {
    author: row.found ? { displayName: row.sender_display_name, username: row.sender_username } : null,
    groupTitle: row.title,
  };
}
