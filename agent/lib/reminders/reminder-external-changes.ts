/**
 * Reminder changes that come from a person's edits in an external calendar (#596).
 *
 * Exports:
 * - `listRemindersForExternalCopies`: the live reminders a calendar profile shows, with the fields a copy
 *   is computed from.
 * - `deleteReminderFromExternal`: a copy deleted in the calendar deletes its reminder.
 * - `applyExternalEdit`: a copy moved, renamed or re-repeated in the calendar changes its reminder.
 * - `createReminderFromExternalEvent`: a person's own event becomes a reminder.
 * - Types of the above.
 *
 * The writes run in the caller's transaction (`tx`), so a connector records which event it handled in
 * the same transaction and a retried cycle sees the event as handled. Each write locks the reminder's
 * row, as the model's own write does, so a calendar edit and a model write of one reminder wait for each
 * other and neither loses the other. A reminder being delivered right now is left for the next minute.
 * Every change is audited with the caller's `source` label; a reminder created from an event also carries
 * `time: 'event'`, by which the timezone correction knows its moment was set by the calendar.
 */
import type { PoolClient } from "pg";

import { database } from "../database.js";
import { nextAnchoredOccurrence } from "../scheduling/next-occurrence.js";
import { instantToLocal, recurrenceAnchor } from "../scheduling/wall-clock.js";
import { REMINDER_CONTENT_MAX_LENGTH } from "./reminder-config.js";
import type { ReminderRecurrence, ReminderRecurrenceUnit, ReminderStatus } from "./reminder-record.js";

const LOCAL_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS'`;
/** The journal mark of a reminder whose moment an external calendar's event set. */
const EVENT_TIME = "event";

export interface ExternalCopyScope {
  readonly familyId: string;
  /** The personal calendar's owner; null for the family calendar. */
  readonly ownerUserId: string | null;
  readonly scope: "family" | "personal";
}

export interface QuietHours {
  /** `HH:MM:SS`, exclusive. */
  end: string;
  /** `HH:MM:SS`, inclusive; a window with start > end crosses midnight. */
  start: string;
}

/** Local date-times are wall-clock strings `YYYY-MM-DDTHH:MM:SS` in the reminder's IANA timezone. */
export interface ReminderForExternalCopy {
  /** Local anchor of the recurrence; equals the first run for a one-time reminder. */
  anchorLocal: string;
  /** The reminder text without its reply-button markup. */
  content: string;
  /** Local wall-clock time of the current scheduled run, before quiet hours. */
  dueLocal: string;
  id: string;
  /** Quiet hours of the reminder's author, which delay its delivery. */
  quiet: QuietHours | null;
  recurrence: ReminderRecurrence | null;
  status: ReminderStatus;
  timezone: string;
  updatedAt: Date;
}

export interface ExternalRecurrence {
  anchorDay: number;
  anchorMonth: number;
  recurrence: ReminderRecurrence;
}

export interface ExternalSchedule {
  recurrence: ExternalRecurrence | null;
  /**
   * The intended local start in the reminder's zone. A copy shown later by quiet hours keeps its
   * unshifted start here, so the delay is never written into the reminder itself.
   */
  startLocal: string;
}

export interface ExternalEdit {
  /** The whole new reminder text. */
  content?: string;
  schedule?: ExternalSchedule;
}

export type ExternalDeleteResult = "busy" | "deleted";
export type ExternalEditResult = "applied" | "busy" | "delivered" | "missing" | { unsupported: "past" };
export type ExternalCreateResult = "no_family_group" | "past" | "settings_missing" | { reminderId: string };

interface ReminderSourceRow {
  anchor_local: string;
  content: string;
  due_local: string;
  id: string;
  quiet_end: string | null;
  quiet_start: string | null;
  recurrence_interval: number | null;
  recurrence_unit: ReminderRecurrenceUnit | null;
  status: ReminderStatus;
  timezone: string;
  updated_at: Date;
}

/** The live reminders a profile shows: personal ones of its owner, or the family's. */
export async function listRemindersForExternalCopies(scope: ExternalCopyScope): Promise<ReminderForExternalCopy[]> {
  const result = await database().query<ReminderSourceRow>(
    `SELECT reminder.id, reminder.content, reminder.timezone, reminder.status::text AS status,
            reminder.recurrence_unit::text AS recurrence_unit, reminder.recurrence_interval,
            reminder.updated_at,
            to_char(reminder.recurrence_anchor_local, ${LOCAL_FORMAT}) AS anchor_local,
            to_char(reminder.due_at AT TIME ZONE reminder.timezone, ${LOCAL_FORMAT}) AS due_local,
            to_char(settings.quiet_start, 'HH24:MI:SS') AS quiet_start,
            to_char(settings.quiet_end, 'HH24:MI:SS') AS quiet_end
     FROM reminders AS reminder
     LEFT JOIN user_notification_settings AS settings ON settings.user_id = reminder.author_user_id
     WHERE reminder.family_id = $1
       AND reminder.status IN ('active', 'leased', 'paused', 'failed')
       AND ((reminder.scope = 'personal' AND $2 = 'personal' AND reminder.owner_user_id = $3)
         OR (reminder.scope = 'family' AND $2 = 'family'))
     ORDER BY reminder.due_at, reminder.id`,
    [scope.familyId, scope.scope, scope.ownerUserId],
  );
  return result.rows.map((row) => ({
    anchorLocal: row.anchor_local,
    content: row.content,
    dueLocal: row.due_local,
    id: row.id,
    quiet: row.quiet_start && row.quiet_end ? { end: row.quiet_end, start: row.quiet_start } : null,
    recurrence: row.recurrence_unit && row.recurrence_interval
      ? { interval: row.recurrence_interval, unit: row.recurrence_unit }
      : null,
    status: row.status,
    timezone: row.timezone,
    updatedAt: row.updated_at,
  }));
}

async function audit(
  tx: PoolClient,
  input: {
    actorUserId: string;
    eventType: string;
    familyId: string;
    metadata?: Record<string, unknown>;
    reminderId: string;
    source: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_events (family_id, actor_user_id, event_type, subject_id, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [input.familyId, input.actorUserId, input.eventType, input.reminderId, JSON.stringify({ ...input.metadata, source: input.source })],
  );
}

/**
 * Sets the reminder's schedule from an anchor and moves a series anchored in the past to its next
 * run, with the same arithmetic the dispatcher uses.
 */
async function scheduleFrom(
  tx: PoolClient,
  reminderId: string,
  anchorLocal: string,
  recurrence: ReminderRecurrence | null,
  now: Date,
): Promise<void> {
  const updated = await tx.query<{ due_at: Date }>(
    `UPDATE reminders
     SET recurrence_unit = $2::reminder_recurrence_unit, recurrence_interval = $3,
         recurrence_anchor_local = $4::timestamp,
         recurrence_anchor_at = $4::timestamp AT TIME ZONE timezone,
         occurrence_index = 0,
         due_at = $4::timestamp AT TIME ZONE timezone,
         available_at = $4::timestamp AT TIME ZONE timezone,
         delayed_by_quiet_hours = false, attempts = 0, last_error_code = NULL, updated_at = now()
     WHERE id = $1
     RETURNING due_at`,
    [reminderId, recurrence?.unit ?? null, recurrence?.interval ?? null, anchorLocal],
  );
  if (recurrence === null || updated.rows[0]!.due_at > now) return;
  const next = await nextAnchoredOccurrence(tx, "reminders", reminderId, now);
  await tx.query(
    "UPDATE reminders SET due_at = $2, available_at = $2, occurrence_index = $3 WHERE id = $1",
    [reminderId, next.next_run_at, next.next_index],
  );
}

async function localInstant(tx: PoolClient, local: string, timeZone: string): Promise<Date> {
  const result = await tx.query<{ at: Date }>("SELECT ($1::timestamp AT TIME ZONE $2) AS at", [local, timeZone]);
  return result.rows[0]!.at;
}

function anchorOf(startLocal: string, recurrence: ExternalRecurrence | null): string {
  return recurrence === null
    ? startLocal
    : recurrenceAnchor(startLocal, { day: recurrence.anchorDay, month: recurrence.anchorMonth, unit: recurrence.recurrence.unit });
}

function boundedContent(content: string): string {
  return content.slice(0, REMINDER_CONTENT_MAX_LENGTH);
}

/** Deletes the reminder unless it is being delivered; one already gone counts as deleted. */
export async function deleteReminderFromExternal(
  tx: PoolClient,
  input: { actorUserId: string; familyId: string; reminderId: string; source: string },
): Promise<ExternalDeleteResult> {
  const reminder = await tx.query<{ scope: string; status: ReminderStatus }>(
    "SELECT scope::text AS scope, status FROM reminders WHERE id = $1 AND family_id = $2 FOR UPDATE",
    [input.reminderId, input.familyId],
  );
  const row = reminder.rows[0];
  if (row?.status === "leased") return "busy";
  if (row) {
    await audit(tx, {
      actorUserId: input.actorUserId,
      eventType: "reminder.deleted",
      familyId: input.familyId,
      metadata: { scope: row.scope },
      reminderId: input.reminderId,
      source: input.source,
    });
    await tx.query("DELETE FROM reminders WHERE id = $1", [input.reminderId]);
  }
  return "deleted";
}

export async function applyExternalEdit(
  tx: PoolClient,
  input: { actorUserId: string; edit: ExternalEdit; familyId: string; now: Date; reminderId: string; source: string },
): Promise<ExternalEditResult> {
  const reminder = await tx.query<{ status: ReminderStatus; timezone: string }>(
    "SELECT status, timezone FROM reminders WHERE id = $1 AND family_id = $2 FOR UPDATE",
    [input.reminderId, input.familyId],
  );
  const row = reminder.rows[0];
  if (!row) return "missing";
  if (row.status === "leased") return "busy";
  if (row.status === "completed") return "delivered";

  const schedule = input.edit.schedule;
  if (schedule !== undefined) {
    if (schedule.recurrence === null && await localInstant(tx, schedule.startLocal, row.timezone) <= input.now) {
      return { unsupported: "past" as const };
    }
    await scheduleFrom(tx, input.reminderId, anchorOf(schedule.startLocal, schedule.recurrence), schedule.recurrence?.recurrence ?? null, input.now);
  }
  if (input.edit.content !== undefined) {
    await tx.query(
      "UPDATE reminders SET content = $2, updated_at = now() WHERE id = $1",
      [input.reminderId, boundedContent(input.edit.content)],
    );
  }
  await audit(tx, {
    actorUserId: input.actorUserId,
    eventType: "reminder.updated",
    familyId: input.familyId,
    reminderId: input.reminderId,
    source: input.source,
  });
  return "applied";
}

/**
 * A personal reminder goes to its author's private chat; a family one to the family's earliest family
 * group. The start is the event's moment, read in the author's zone, or a local time the calendar chose
 * (an all-day event).
 */
export async function createReminderFromExternalEvent(
  tx: PoolClient,
  input: {
    actorUserId: string;
    authorUserId: string;
    content: string;
    familyId: string;
    now: Date;
    recurrence: ExternalRecurrence | null;
    scope: "family" | "personal";
    source: string;
    start: { instant: Date } | { local: string };
  },
): Promise<ExternalCreateResult> {
  const settings = await tx.query<{ telegram_user_id: string; timezone: string }>(
    `SELECT settings.timezone, author.telegram_user_id
     FROM user_notification_settings AS settings JOIN users AS author ON author.id = settings.user_id
     WHERE settings.user_id = $1`,
    [input.authorUserId],
  );
  const author = settings.rows[0];
  if (!author) return "settings_missing";

  const personal = input.scope === "personal";
  const destination = personal
    ? { chatId: author.telegram_user_id, groupId: null }
    : await familyGroup(tx, input.familyId);
  if (destination === null) return "no_family_group";

  const startLocal = "instant" in input.start ? instantToLocal(input.start.instant, author.timezone) : input.start.local;
  const anchorLocal = anchorOf(startLocal, input.recurrence);
  const recurrence = input.recurrence?.recurrence ?? null;
  if (recurrence === null && await localInstant(tx, startLocal, author.timezone) <= input.now) return "past";

  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO reminders
       (family_id, owner_user_id, author_user_id, group_id, scope, content, timezone, telegram_chat_id,
        recurrence_unit, recurrence_interval, recurrence_anchor_local, recurrence_anchor_at, due_at, available_at)
     VALUES ($1, $2, $3, $4, $5::reminder_scope, $6, $7, $8, NULL, NULL, $9::timestamp,
             $9::timestamp AT TIME ZONE $7, $9::timestamp AT TIME ZONE $7, $9::timestamp AT TIME ZONE $7)
     RETURNING id`,
    [
      input.familyId,
      personal ? input.authorUserId : null,
      input.authorUserId,
      destination.groupId,
      input.scope,
      boundedContent(input.content),
      author.timezone,
      destination.chatId,
      anchorLocal,
    ],
  );
  const reminderId = inserted.rows[0]!.id;
  if (recurrence !== null) await scheduleFrom(tx, reminderId, anchorLocal, recurrence, input.now);
  await audit(tx, {
    actorUserId: input.actorUserId,
    eventType: "reminder.created",
    familyId: input.familyId,
    metadata: { recurrence: recurrence?.unit ?? "once", scope: input.scope, time: EVENT_TIME },
    reminderId,
    source: input.source,
  });
  return { reminderId };
}

/** Family reminders made in a calendar go to the family's earliest registered family group. */
async function familyGroup(tx: PoolClient, familyId: string): Promise<{ chatId: string; groupId: string } | null> {
  const group = await tx.query<{ id: string; telegram_chat_id: string }>(
    `SELECT id, telegram_chat_id FROM telegram_groups
     WHERE family_id = $1 AND type = 'family_private'
     ORDER BY created_at, id LIMIT 1`,
    [familyId],
  );
  const row = group.rows[0];
  return row ? { chatId: row.telegram_chat_id, groupId: row.id } : null;
}
