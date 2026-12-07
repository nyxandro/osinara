/**
 * Reminder changes that come from a person's edits in Google Calendar.
 *
 * Exports:
 * - `deleteReminderFromCalendar`: a copy deleted in Google deletes its reminder.
 * - `applyCalendarEdit`: a copy moved, renamed or re-repeated in Google changes its reminder.
 * - `createReminderFromEvent`: a person's own event in the mirror calendar becomes a reminder.
 *
 * The reminder itself is written by the reminders module (`reminder-external-changes.ts`); here each
 * change runs in one transaction with the copy it came from, so a retried cycle sees the event as already
 * handled. A reminder being delivered right now is left for the next minute. Every change is audited with
 * `source: google_calendar`.
 */
import { withTransaction } from "../connector-transactions.js";
import {
  applyExternalEdit,
  createReminderFromExternalEvent,
  deleteReminderFromExternal,
  type ExternalEdit,
  type ExternalEditResult,
  type ExternalRecurrence,
  type ExternalSchedule,
} from "../reminders/reminder-external-changes.js";
import type { CalendarMirrorActor, CalendarMirrorProfile } from "./calendar-mirror-contract.js";
import { CALENDAR_MIRROR_ALL_DAY_REMINDER_TIME } from "./calendar-mirror-config.js";

/** The journal's label of changes made in Google; stored reminders already carry it. */
const AUDIT_SOURCE = "google_calendar";

export type CalendarRecurrence = ExternalRecurrence;
export type CalendarSchedule = ExternalSchedule;
/** The whole new reminder text, of which only the first line comes from Google, and the new schedule. */
export type CalendarEdit = ExternalEdit;

export type CalendarDeleteResult = "busy" | "deleted";

export async function deleteReminderFromCalendar(input: {
  actorUserId: string;
  copyId: string;
  familyId: string;
  reminderId: string;
}): Promise<CalendarDeleteResult> {
  return await withTransaction(async (tx) => {
    const result = await deleteReminderFromExternal(tx, {
      actorUserId: input.actorUserId,
      familyId: input.familyId,
      reminderId: input.reminderId,
      source: AUDIT_SOURCE,
    });
    if (result === "deleted") await tx.query("DELETE FROM calendar_mirror_copies WHERE id = $1", [input.copyId]);
    return result;
  });
}

export type CalendarEditResult = ExternalEditResult;

export async function applyCalendarEdit(input: {
  actorUserId: string;
  copyId: string;
  edit: CalendarEdit;
  etag: string | null;
  eventUpdated: Date | null;
  familyId: string;
  now: Date;
  reminderId: string;
}): Promise<CalendarEditResult> {
  return await withTransaction(async (tx) => {
    const result = await applyExternalEdit(tx, {
      actorUserId: input.actorUserId,
      edit: input.edit,
      familyId: input.familyId,
      now: input.now,
      reminderId: input.reminderId,
      source: AUDIT_SOURCE,
    });
    if (result === "applied") {
      await tx.query(
        "UPDATE calendar_mirror_copies SET etag = $2, event_updated = $3, updated_at = now() WHERE id = $1",
        [input.copyId, input.etag, input.eventUpdated],
      );
    }
    return result;
  });
}

export type CreateFromEventResult = "no_family_group" | "past" | "settings_missing" | { reminderId: string };

export async function createReminderFromEvent(input: {
  actor: CalendarMirrorActor;
  content: string;
  etag: string | null;
  eventId: string;
  eventUpdated: Date | null;
  now: Date;
  profile: CalendarMirrorProfile;
  recurrence: CalendarRecurrence | null;
  start: { allDayDate: string } | { instant: Date };
}): Promise<CreateFromEventResult> {
  const { profile } = input;
  // A personal profile's reminders are its owner's; family reminders are written for the family owner.
  const authorId = profile.scope === "personal" ? profile.ownerUserId : input.actor.userId;
  if (authorId === null) throw new Error("AGENT_CALENDAR_MIRROR_PROFILE_OWNER_MISSING: у личного профиля нет хозяина");

  return await withTransaction(async (tx) => {
    const existing = await tx.query<{ reminder_id: string }>(
      `SELECT reminder_id FROM calendar_mirror_copies
       WHERE workspace_id = $1 AND event_id = $2 AND kind = 'copy' AND reminder_id IS NOT NULL`,
      [profile.workspaceId, input.eventId],
    );
    if (existing.rows[0]) return { reminderId: existing.rows[0].reminder_id };

    const created = await createReminderFromExternalEvent(tx, {
      actorUserId: input.actor.userId,
      authorUserId: authorId,
      content: input.content,
      familyId: profile.familyId,
      now: input.now,
      recurrence: input.recurrence,
      scope: profile.scope,
      source: AUDIT_SOURCE,
      start: "instant" in input.start
        ? { instant: input.start.instant }
        : { local: `${input.start.allDayDate}T${CALENDAR_MIRROR_ALL_DAY_REMINDER_TIME}` },
    });
    if (typeof created === "string") return created;
    await tx.query(
      `INSERT INTO calendar_mirror_copies (workspace_id, kind, reminder_id, event_id, etag, event_updated)
       VALUES ($1, 'copy', $2, $3, $4, $5)
       ON CONFLICT (workspace_id, event_id) DO UPDATE
       SET kind = 'copy', reminder_id = EXCLUDED.reminder_id, etag = EXCLUDED.etag,
           event_updated = EXCLUDED.event_updated, fingerprint = NULL, pushed = NULL,
           rejected_fingerprint = NULL, updated_at = now()`,
      [profile.workspaceId, created.reminderId, input.eventId, input.etag, input.eventUpdated],
    );
    return created;
  });
}
