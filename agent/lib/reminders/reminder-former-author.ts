/**
 * Reminders of a person the owner took out of the family, or of a removed guest (#642).
 *
 * Exports:
 * - `pauseFormerAuthorReminders`: pauses every active reminder whose author has no access any more.
 * - `HandedOverReminders`, `handOverFamilyReminders`: a removed member's shared reminders go on under the owner's name.
 * - `adoptFormerAuthorReminder`: a reminder the owner puts back on schedule becomes the owner's.
 * - `SHARED_REMINDER`: which family reminders are everybody's.
 *
 * A membership ends only by the owner's own decision, so an author without one is no failure and alerts nobody. A
 * reminder is ready-made text and calls no model, so the family's ones may go on in the owner's name; a personal one
 * waits for its person to come back.
 */
import type { PoolClient } from "pg";

import type { ReminderAuthorization } from "./reminder-context.js";
import { type MutableReminderRow, REMINDER_LIVE_STATUSES } from "./reminder-repository-helpers.js";

const AUTHOR_IS_GONE = `NOT EXISTS (
  SELECT 1 FROM family_memberships AS author WHERE author.family_id = reminder.family_id AND author.user_id = reminder.author_user_id
)`;

/** A family reminder set through a private question (`/me`) is its asker's own: it calls them by name in the group. */
export const SHARED_REMINDER = "mention_telegram_user_id IS NULL";

export async function pauseFormerAuthorReminders(client: Pick<PoolClient, "query">, now: Date): Promise<void> {
  const paused = await client.query<{ id: string }>(
    `UPDATE reminders AS reminder
        SET status = 'paused', updated_at = $1
      WHERE reminder.status = 'active' AND reminder.scope <> 'group'
        AND ${AUTHOR_IS_GONE}
      RETURNING reminder.id::text`,
    [now],
  );
  if (paused.rows.length > 0) {
    console.info(JSON.stringify({ code: "AGENT_REMINDERS_OF_FORMER_AUTHOR_PAUSED", reminderIds: paused.rows.map((row) => row.id) }));
  }
}

export interface HandedOverReminders {
  readonly count: number;
  /** Texts of those that come due inside the owner's quiet hours: from now on those hold them back. */
  readonly heldByQuietHours: readonly string[];
}

/** Every live shared one, a reminder being sent this very moment included. */
export async function handOverFamilyReminders(
  client: Pick<PoolClient, "query">,
  input: { readonly familyId: string; readonly formerUserId: string; readonly ownerUserId: string },
): Promise<HandedOverReminders> {
  const moved = await client.query<{ content: string; held: boolean }>(
    `UPDATE reminders AS reminder SET author_user_id = $3, updated_at = now()
      WHERE reminder.family_id = $1 AND reminder.author_user_id = $2 AND reminder.scope = 'family' AND ${SHARED_REMINDER}
        AND reminder.status IN ${REMINDER_LIVE_STATUSES}
      RETURNING reminder.content, reminder.status <> 'paused' AND EXISTS (
        SELECT 1 FROM user_notification_settings AS settings
         WHERE settings.user_id = $3 AND settings.quiet_start IS NOT NULL AND settings.quiet_end IS NOT NULL
           AND CASE WHEN settings.quiet_start < settings.quiet_end
             THEN (reminder.due_at AT TIME ZONE settings.timezone)::time >= settings.quiet_start
              AND (reminder.due_at AT TIME ZONE settings.timezone)::time < settings.quiet_end
             ELSE (reminder.due_at AT TIME ZONE settings.timezone)::time >= settings.quiet_start
               OR (reminder.due_at AT TIME ZONE settings.timezone)::time < settings.quiet_end END
      ) AS held`,
    [input.familyId, input.formerUserId, input.ownerUserId],
  );
  return { count: moved.rows.length, heldByQuietHours: moved.rows.filter((row) => row.held).map((row) => row.content) };
}

/**
 * The owner puts a former member's family reminder back on schedule: it becomes the owner's, or the next minute would
 * pause it again. It no longer calls the person who had asked for it.
 */
export async function adoptFormerAuthorReminder(
  client: Pick<PoolClient, "query">, auth: ReminderAuthorization, reminder: MutableReminderRow,
): Promise<void> {
  if (reminder.scope !== "family" || reminder.author_user_id === auth.userId) return;
  const adopted = await client.query(
    `UPDATE reminders AS reminder SET author_user_id = $2, mention_telegram_user_id = NULL, mention_name = NULL
      WHERE reminder.id = $1 AND ${AUTHOR_IS_GONE}
        AND EXISTS (SELECT 1 FROM family_memberships WHERE family_id = reminder.family_id AND user_id = $2 AND role = 'owner')`,
    [reminder.id, auth.userId],
  );
  // What follows in the same transaction reads the author from the row it already holds.
  if (adopted.rowCount === 1) reminder.author_user_id = auth.userId;
}
