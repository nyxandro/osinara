/**
 * Durable reminder dispatch queue boundary.
 *
 * Exports:
 * - `ClaimedReminder`: leased, authorization-revalidated Telegram delivery.
 * - `reminderDispatchRepository`: claim, side-effect marker, completion, and terminal failure.
 */
import type { PoolClient } from "pg";

import { AppError } from "../app-error.js";
import { database } from "../database.js";
import { recordOperationalIncident } from "../operational-incidents/owner-alerts.js";
import { nextAnchoredOccurrence } from "../scheduling/next-occurrence.js";
import {
  type ProactiveDeliveryReceipt,
  recordProactiveDelivery,
} from "../proactive-deliveries/proactive-delivery-repository.js";
import {
  REMINDER_DISPATCH_LATE_AFTER_MILLISECONDS,
  REMINDER_DISPATCH_MAX_SAFE_ATTEMPTS,
} from "./reminder-config.js";
import type { ReplyButtonRows } from "../reply-buttons/reply-button-contract.js";
import { pauseFormerAuthorReminders } from "./reminder-former-author.js";
import type { ReminderRecurrenceUnit, ReminderScope } from "./reminder-record.js";

export interface ClaimedReminder {
  /** Who may tap the reminder's buttons: its author, as a Telegram user id. */
  addresseeTelegramUserId: string | null;
  /** The author's current family role: its files are read with the author's rights. Null in a public chat. */
  authorRole: "member" | "owner" | "recovery_owner" | null;
  /** Null for a public chat's reminder: its author has no account here. */
  authorUserId: string | null;
  buttons: ReplyButtonRows | null;
  content: string;
  delayed: boolean;
  dueAt: string;
  familyId: string;
  forumTopicId: string | null;
  groupId: string | null;
  id: string;
  leaseToken: string;
  messageThreadId: string | null;
  /** The person a private question's reminder marks at its start (#467); null for any other reminder. */
  mention: { readonly name: string; readonly telegramUserId: string } | null;
  ownerUserId: string | null;
  scope: ReminderScope;
  telegramChatId: string;
  telegramChatType: string | null;
  timezone: string;
}

interface ClaimOptions {
  leaseMilliseconds: number;
  limit: number;
  now: Date;
}

interface ClaimedRow {
  addressee_telegram_user_id: string | null;
  author_role: ClaimedReminder["authorRole"];
  author_user_id: string | null;
  content: string;
  delayed: boolean;
  due_at: Date;
  family_id: string;
  forum_topic_id: string | null;
  group_id: string | null;
  id: string;
  lease_token: string;
  message_thread_id: string | null;
  mention_name: string | null;
  mention_telegram_user_id: string | null;
  owner_user_id: string | null;
  reply_buttons: ReplyButtonRows | null;
  scope: ReminderScope;
  telegram_chat_id: string;
  telegram_chat_type: string | null;
  timezone: string;
}

function requireClaimOptions(options: ClaimOptions): void {
  if (
    !(options.now instanceof Date) ||
    Number.isNaN(options.now.getTime()) ||
    !Number.isInteger(options.limit) ||
    options.limit < 1 ||
    !Number.isInteger(options.leaseMilliseconds) ||
    options.leaseMilliseconds < 1
  ) {
    throw new AppError(
      "AGENT_REMINDER_CLAIM_INVALID",
      "Диспетчер получил некорректные параметры напоминаний",
    );
  }
}

/**
 * Ends an occurrence that was not delivered, or whose delivery is unknown, without repeating it (#535): a
 * one-off reminder fails; a repeating one moves on to its first time after `after`, keeping the code, so one
 * failed or unconfirmed delivery no longer ends the whole series (the owner's rule of 18.11.2026).
 */
async function closeUndeliveredOccurrence(
  client: PoolClient,
  row: { readonly family_id: string; readonly id: string },
  errorCode: string,
  after: Date,
): Promise<void> {
  await recordFailures(client, [row], errorCode, after);
  const reminder = await client.query<{ recurrence_unit: ReminderRecurrenceUnit | null }>(
    "SELECT recurrence_unit FROM reminders WHERE id = $1", [row.id],
  );
  if (reminder.rows[0]?.recurrence_unit != null) {
    // A savepoint per reminder: one whose next time cannot be computed must not roll back the whole claim,
    // which would stop every reminder each minute; it fails alone instead.
    await client.query("SAVEPOINT next_occurrence");
    try {
      const next = await nextAnchoredOccurrence(client, "reminders", row.id, after);
      await client.query(
        `UPDATE reminders
            SET status = 'active', occurrence_index = $2, due_at = $3, available_at = $3, attempts = 0,
                lease_token = NULL, lease_expires_at = NULL, dispatch_started_at = NULL, delayed_by_quiet_hours = false,
                last_error_code = $4, updated_at = $5
          WHERE id = $1`,
        [row.id, next.next_index, next.next_run_at, errorCode, after],
      );
      await client.query("RELEASE SAVEPOINT next_occurrence");
      return;
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT next_occurrence");
      console.error(JSON.stringify({
        code: "AGENT_REMINDER_NEXT_OCCURRENCE_FAILED", error: error instanceof Error ? error.message : String(error), reminderId: row.id,
      }));
    }
  }
  await client.query(
    `UPDATE reminders
        SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, dispatch_started_at = NULL,
            last_error_code = $2, updated_at = $3
      WHERE id = $1`,
    [row.id, errorCode, after],
  );
}

/**
 * One owner notice per reminder, cause and UTC day: a repeating reminder now goes on after a failure (#535),
 * and a member who blocked the bot must not bring the owner a notice every hour of every day.
 */
async function recordFailures(
  client: PoolClient,
  rows: readonly { family_id: string; id: string }[],
  errorCode: string,
  at: Date,
): Promise<void> {
  for (const row of rows) {
    await recordOperationalIncident({ key: `reminder:${row.id}:${errorCode}:${at.toISOString().slice(0, 10)}`,
      code: "AGENT_REMINDER_DELIVERY_FAILED", summary: "Не удалось подтвердить доставку напоминания. Проверьте его состояние.",
      context: { reminderId: row.id, causeCode: errorCode } }, client);
    await client.query(
      `INSERT INTO audit_events (family_id, event_type, subject_id, metadata)
       VALUES ($1, 'reminder.delivery_failed', $2, jsonb_build_object('code', $3::text))`,
      [row.family_id, row.id, errorCode],
    );
  }
}

export const reminderDispatchRepository = {
  async claimDue(options: ClaimOptions): Promise<ClaimedReminder[]> {
    requireClaimOptions(options);
    const client = await database().connect();
    try {
      await client.query("BEGIN");

      // Once Telegram dispatch starts, an expired lease is ambiguous and must never auto-repeat.
      const ambiguous = await client.query<{ family_id: string; id: string }>(
        `SELECT id, family_id FROM reminders
          WHERE status = 'leased' AND lease_expires_at < $1 AND dispatch_started_at IS NOT NULL
          FOR UPDATE`,
        [options.now],
      );
      for (const row of ambiguous.rows) {
        await closeUndeliveredOccurrence(client, row, "AGENT_REMINDER_DELIVERY_AMBIGUOUS", options.now);
      }

      // A crash before the side-effect marker is safe to recover, but retries remain explicitly bounded.
      const exhausted = await client.query<{ family_id: string; id: string }>(
        `SELECT id, family_id FROM reminders
          WHERE status = 'leased' AND lease_expires_at < $1 AND dispatch_started_at IS NULL AND attempts >= $2
          FOR UPDATE`,
        [options.now, REMINDER_DISPATCH_MAX_SAFE_ATTEMPTS],
      );
      for (const row of exhausted.rows) {
        await closeUndeliveredOccurrence(client, row, "AGENT_REMINDER_DELIVERY_ATTEMPTS_EXHAUSTED", options.now);
      }
      await client.query(
        `UPDATE reminders
         SET status = 'active', lease_token = NULL, lease_expires_at = NULL, updated_at = $1
         WHERE status = 'leased' AND lease_expires_at < $1 AND dispatch_started_at IS NULL
           AND attempts < $2`,
        [options.now, REMINDER_DISPATCH_MAX_SAFE_ATTEMPTS],
      );

      // A person the owner took out of the family: their reminders wait paused, and that is no failure (#642).
      await pauseFormerAuthorReminders(client, options.now);

      // Changed trust zones invalidate a proactive destination fail-closed.
      const invalid = await client.query<{ family_id: string; id: string }>(
        `UPDATE reminders AS reminder
         SET status = 'failed', last_error_code = 'AGENT_REMINDER_DESTINATION_REVOKED',
             updated_at = $1
         WHERE reminder.status = 'active' AND (
            (
              reminder.scope = 'family' AND NOT EXISTS (
                SELECT 1 FROM telegram_groups AS group_row
                WHERE group_row.id = reminder.group_id AND group_row.family_id = reminder.family_id
                  AND group_row.telegram_chat_id = reminder.telegram_chat_id
                  AND group_row.type = 'family_private'
              )
            ) OR (
              -- A public-chat reminder lives only while its chat is still the same external group.
              reminder.scope = 'group' AND NOT EXISTS (
                SELECT 1 FROM telegram_groups AS group_row
                WHERE group_row.id = reminder.group_id AND group_row.family_id = reminder.family_id
                  AND group_row.telegram_chat_id = reminder.telegram_chat_id
                  AND group_row.type = 'external'
              )
            )
          )
         RETURNING reminder.id, reminder.family_id`,
        [options.now],
      );
      await recordFailures(client, invalid.rows, "AGENT_REMINDER_DESTINATION_REVOKED", options.now);

      // Quiet hours defer availability while retaining the original due_at for delayed-delivery notice.
      await client.query(
        `UPDATE reminders AS reminder
         SET available_at = (
               (($1 AT TIME ZONE settings.timezone)::date + settings.quiet_end) +
               make_interval(days => CASE
                 WHEN settings.quiet_start > settings.quiet_end
                   AND ($1 AT TIME ZONE settings.timezone)::time >= settings.quiet_start
                 THEN 1 ELSE 0 END)
             ) AT TIME ZONE settings.timezone,
             delayed_by_quiet_hours = true,
             updated_at = $1
         FROM user_notification_settings AS settings
         WHERE reminder.status = 'active' AND reminder.author_user_id = settings.user_id
           AND reminder.available_at <= $1
           AND settings.quiet_start IS NOT NULL AND settings.quiet_end IS NOT NULL
           AND (
             (settings.quiet_start < settings.quiet_end
               AND ($1 AT TIME ZONE settings.timezone)::time >= settings.quiet_start
               AND ($1 AT TIME ZONE settings.timezone)::time < settings.quiet_end) OR
             (settings.quiet_start > settings.quiet_end
               AND (($1 AT TIME ZONE settings.timezone)::time >= settings.quiet_start
                 OR ($1 AT TIME ZONE settings.timezone)::time < settings.quiet_end))
           )`,
        [options.now],
      );

      const claimed = await client.query<ClaimedRow>(
        `WITH candidates AS (
           SELECT reminder.id
           FROM reminders AS reminder
           WHERE reminder.status = 'active' AND reminder.available_at <= $1
             AND reminder.attempts < $4
             AND (
               -- A public-chat reminder has no account behind its author, so membership cannot
               -- gate it. Its own destination is revalidated by the revocation sweep above.
               reminder.scope = 'group' OR EXISTS (
                 SELECT 1 FROM family_memberships AS membership
                 WHERE membership.family_id = reminder.family_id
                   AND membership.user_id = reminder.author_user_id
               )
             )
           ORDER BY reminder.available_at, reminder.id
           FOR UPDATE OF reminder SKIP LOCKED
           LIMIT $2
         )
         UPDATE reminders AS reminder
         SET status = 'leased', attempts = attempts + 1, lease_token = gen_random_uuid(),
             lease_expires_at = $1 + ($3::text || ' milliseconds')::interval,
             dispatch_started_at = NULL, updated_at = $1
         FROM candidates
         WHERE reminder.id = candidates.id
         RETURNING reminder.id, reminder.family_id, reminder.owner_user_id, reminder.author_user_id, reminder.group_id,
                   reminder.content, reminder.scope, reminder.timezone, reminder.telegram_chat_id,
                    reminder.message_thread_id::text, reminder.forum_topic_id::text,
                    reminder.due_at, reminder.lease_token::text, reminder.reply_buttons,
                    reminder.mention_telegram_user_id, reminder.mention_name,
                   CASE WHEN reminder.scope = 'group' THEN reminder.author_telegram_user_id
                        ELSE (SELECT author.telegram_user_id FROM users AS author WHERE author.id = reminder.author_user_id)
                   END AS addressee_telegram_user_id,
                   (SELECT membership.role::text FROM family_memberships AS membership
                     WHERE membership.family_id = reminder.family_id
                       AND membership.user_id = reminder.author_user_id) AS author_role,
                   CASE WHEN reminder.scope = 'personal' THEN 'private'
                        ELSE (SELECT group_row.telegram_chat_type FROM telegram_groups AS group_row WHERE group_row.id = reminder.group_id)
                   END AS telegram_chat_type,
                   (reminder.delayed_by_quiet_hours OR reminder.due_at < $1 - ($5::text || ' milliseconds')::interval) AS delayed`,
        [
          options.now,
          options.limit,
          options.leaseMilliseconds,
          REMINDER_DISPATCH_MAX_SAFE_ATTEMPTS,
          REMINDER_DISPATCH_LATE_AFTER_MILLISECONDS,
        ],
      );
      await client.query("COMMIT");
      return claimed.rows.map((row) => ({
        addresseeTelegramUserId: row.addressee_telegram_user_id,
        authorRole: row.author_role,
        authorUserId: row.author_user_id,
        buttons: row.reply_buttons,
        content: row.content,
        delayed: row.delayed,
        dueAt: row.due_at.toISOString(),
        familyId: row.family_id,
        forumTopicId: row.forum_topic_id,
        groupId: row.group_id,
        id: row.id,
        leaseToken: row.lease_token,
        messageThreadId: row.message_thread_id,
        mention: row.mention_telegram_user_id !== null && row.mention_name !== null
          ? { name: row.mention_name, telegramUserId: row.mention_telegram_user_id }
          : null,
        ownerUserId: row.owner_user_id,
        scope: row.scope,
        telegramChatId: row.telegram_chat_id,
        telegramChatType: row.telegram_chat_type,
        timezone: row.timezone,
      }));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  async markDispatchStarted(id: string, leaseToken: string): Promise<void> {
    const result = await database().query(
      `UPDATE reminders SET dispatch_started_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'leased' AND lease_token = $2
         AND dispatch_started_at IS NULL`,
      [id, leaseToken],
    );
    if (!result.rowCount) {
      throw new AppError(
        "AGENT_REMINDER_LEASE_STALE",
        "Доставка напоминания уже неактуальна",
      );
    }
  },

  async complete(
    job: ClaimedReminder,
    completedAt: Date,
    receipt: ProactiveDeliveryReceipt,
  ): Promise<void> {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      const reminder = await client.query<{
        family_id: string;
        recurrence_unit: ReminderRecurrenceUnit | null;
      }>(
        `SELECT family_id, recurrence_unit FROM reminders
         WHERE id = $1 AND status = 'leased' AND lease_token = $2
           AND dispatch_started_at IS NOT NULL
         FOR UPDATE`,
        [job.id, job.leaseToken],
      );
      const current = reminder.rows[0];
      if (!current) {
        const delivered = await client.query(`SELECT 1 FROM proactive_deliveries WHERE source_kind='reminder' AND source_id=$1
          AND scheduled_for=$2 AND telegram_chat_id=$3 AND telegram_message_id=$4 AND content_text=$5`,
        [job.id, new Date(job.dueAt), job.telegramChatId, receipt.messageId, receipt.text]);
        if (delivered.rowCount === 1) { await client.query("COMMIT"); return; }
        throw new AppError("AGENT_REMINDER_LEASE_STALE", "Доставка напоминания уже неактуальна");
      }

      // The journal row and reminder state commit together after Telegram confirms the message id.
      await recordProactiveDelivery(client, {
        content: receipt.text,
        deliveredAt: completedAt,
        familyId: job.familyId,
        groupId: job.groupId,
        messageThreadId: job.messageThreadId,
        ownerUserId: job.ownerUserId,
        scheduledFor: new Date(job.dueAt),
        scope: job.scope,
        sourceId: job.id,
        sourceKind: "reminder",
        telegramChatId: job.telegramChatId,
        telegramMessageId: receipt.messageId,
        title: null,
      });

      if (current.recurrence_unit === null) {
        await client.query(
          `UPDATE reminders
           SET status = 'completed', lease_token = NULL, lease_expires_at = NULL,
               dispatch_started_at = NULL, delayed_by_quiet_hours = false,
               last_error_code = NULL, updated_at = $2
           WHERE id = $1`,
          [job.id, completedAt],
        );
      } else {
        const next = await nextAnchoredOccurrence(client, "reminders", job.id, completedAt);
        await client.query(
          `UPDATE reminders
           SET status = 'active', occurrence_index = $2, due_at = $3, available_at = $3,
               attempts = 0, lease_token = NULL, lease_expires_at = NULL,
               dispatch_started_at = NULL, delayed_by_quiet_hours = false,
               last_error_code = NULL, updated_at = $4
           WHERE id = $1`,
          [job.id, next.next_index, next.next_run_at, completedAt],
        );
      }
      await client.query(
        `INSERT INTO audit_events (family_id, event_type, subject_id, metadata)
         VALUES ($1, 'reminder.delivered', $2, jsonb_build_object('delayed', $3::boolean))`,
        [current.family_id, job.id, job.delayed],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  /**
   * Closes a due occurrence of a disconnected group's reminder without delivery: a one-off one ends, a
   * repeating one moves to its next time after `at`. Nothing is recorded as delivered or failed (#465).
   */
  async skipWhileGroupDisconnected(job: ClaimedReminder, at: Date): Promise<void> {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      const reminder = await client.query<{ family_id: string; recurrence_unit: ReminderRecurrenceUnit | null }>(
        `SELECT family_id, recurrence_unit FROM reminders
          WHERE id = $1 AND status = 'leased' AND lease_token = $2 AND dispatch_started_at IS NULL
          FOR UPDATE`,
        [job.id, job.leaseToken],
      );
      const current = reminder.rows[0];
      if (!current) throw new AppError("AGENT_REMINDER_LEASE_STALE", "Срабатывание напоминания уже неактуально");
      if (current.recurrence_unit === null) {
        await client.query(
          `UPDATE reminders
              SET status = 'completed', lease_token = NULL, lease_expires_at = NULL, delayed_by_quiet_hours = false,
                  last_error_code = NULL, updated_at = $2
            WHERE id = $1`,
          [job.id, at],
        );
      } else {
        const next = await nextAnchoredOccurrence(client, "reminders", job.id, at);
        await client.query(
          `UPDATE reminders
              SET status = 'active', occurrence_index = $2, due_at = $3, available_at = $3, attempts = 0,
                  lease_token = NULL, lease_expires_at = NULL, delayed_by_quiet_hours = false,
                  last_error_code = NULL, updated_at = $4
            WHERE id = $1`,
          [job.id, next.next_index, next.next_run_at, at],
        );
      }
      await client.query(
        `INSERT INTO audit_events (family_id, event_type, subject_id, metadata)
         VALUES ($1, 'reminder.skipped_group_disconnected', $2, '{}'::jsonb)`,
        [current.family_id, job.id],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  /** The occurrence was not delivered, or its delivery is unknown, at `at`: it is never repeated (#535). */
  async fail(job: ClaimedReminder, errorCode: string, at: Date): Promise<void> {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      const failed = await client.query<{ family_id: string; id: string }>(
        "SELECT id, family_id FROM reminders WHERE id = $1 AND status = 'leased' AND lease_token = $2 FOR UPDATE",
        [job.id, job.leaseToken],
      );
      if (!failed.rows[0]) {
        throw new AppError("AGENT_REMINDER_LEASE_STALE", "Ошибка доставки уже неактуальна");
      }
      await closeUndeliveredOccurrence(client, failed.rows[0], errorCode, at);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },
};
