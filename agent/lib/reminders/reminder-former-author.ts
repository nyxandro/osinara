/**
 * Reminders of a person the owner took out of the family, or of a removed guest (#642).
 *
 * Exports:
 * - `pauseFormerAuthorReminders`: pauses every active reminder whose author has no access any more.
 * - `handOverFamilyReminders`: a removed member's reminders of the family group go on under the owner's name.
 *
 * A membership ends only by the owner's own decision, so an author without one is no failure and alerts nobody. A
 * reminder is ready-made text and calls no model, so the family's ones may go on in the owner's name; a personal one
 * waits for its person to come back.
 */
import type { PoolClient } from "pg";

import { REMINDER_LIVE_STATUSES } from "./reminder-repository-helpers.js";

export async function pauseFormerAuthorReminders(client: Pick<PoolClient, "query">, now: Date): Promise<void> {
  const paused = await client.query<{ id: string }>(
    `UPDATE reminders AS reminder
        SET status = 'paused', updated_at = $1
      WHERE reminder.status = 'active' AND reminder.scope <> 'group'
        AND NOT EXISTS (
          SELECT 1 FROM family_memberships AS author WHERE author.family_id = reminder.family_id AND author.user_id = reminder.author_user_id
        )
      RETURNING reminder.id::text`,
    [now],
  );
  if (paused.rows.length > 0) {
    console.info(JSON.stringify({ code: "AGENT_REMINDERS_OF_FORMER_AUTHOR_PAUSED", reminderIds: paused.rows.map((row) => row.id) }));
  }
}

/** Every live one, a reminder being sent this very moment included; returns how many moved. */
export async function handOverFamilyReminders(
  client: Pick<PoolClient, "query">,
  input: { readonly familyId: string; readonly formerUserId: string; readonly ownerUserId: string },
): Promise<number> {
  const moved = await client.query(
    `UPDATE reminders SET author_user_id = $3, updated_at = now()
      WHERE family_id = $1 AND author_user_id = $2 AND scope = 'family' AND status IN ${REMINDER_LIVE_STATUSES}`,
    [input.familyId, input.formerUserId, input.ownerUserId],
  );
  return moved.rowCount ?? 0;
}
