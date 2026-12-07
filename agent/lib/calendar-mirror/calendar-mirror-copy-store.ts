/**
 * PostgreSQL copies of reminders in the mirror calendar, and the reminders a profile mirrors.
 *
 * Export:
 * - `calendarMirrorCopyStore`: the stored link of each calendar event to its reminder, what the bot
 *   last wrote there, and the reminder fields a copy is computed from.
 * - `CopyWrite`: what is recorded after a copy was written to Google.
 */
import { connectorDatabase } from "../../connectors/host/database.js";
import { listRemindersForExternalCopies } from "../../connectors/host/reminders.js";
import type {
  CalendarMirrorProfile,
  MirrorCopyRow,
  MirrorReminderSource,
  PushedCopy,
} from "./calendar-mirror-contract.js";

const LOCAL_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS'`;

interface CopyRow {
  etag: string | null;
  event_id: string;
  event_updated: Date | null;
  fingerprint: string | null;
  id: string;
  kind: "copy" | "ignored";
  pushed: PushedCopy | null;
  rejected_fingerprint: string | null;
  reminder_id: string | null;
  series_start_local: string | null;
  shown: boolean;
}

function toCopy(row: CopyRow): MirrorCopyRow {
  return {
    etag: row.etag,
    eventId: row.event_id,
    eventUpdated: row.event_updated,
    fingerprint: row.fingerprint,
    id: row.id,
    kind: row.kind,
    pushed: row.pushed,
    rejectedFingerprint: row.rejected_fingerprint,
    reminderId: row.reminder_id,
    seriesStartLocal: row.series_start_local,
    shown: row.shown,
  };
}

const COPY_COLUMNS = `id, kind::text AS kind, reminder_id, event_id, etag, event_updated, fingerprint, pushed,
  to_char(series_start_local, ${LOCAL_FORMAT}) AS series_start_local, shown, rejected_fingerprint`;

export interface CopyWrite {
  etag: string | null;
  eventUpdated: Date | null;
  fingerprint: string;
  pushed: PushedCopy | null;
  seriesStartLocal: string | null;
  shown: boolean;
}

export const calendarMirrorCopyStore = {
  /** The live reminders a profile mirrors: personal ones of its owner, or the family's. */
  async mirrorReminders(profile: CalendarMirrorProfile): Promise<MirrorReminderSource[]> {
    return await listRemindersForExternalCopies({ familyId: profile.familyId, ownerUserId: profile.ownerUserId, scope: profile.scope });
  },

  async copies(workspaceId: string): Promise<MirrorCopyRow[]> {
    const result = await connectorDatabase().query<CopyRow>(
      `SELECT ${COPY_COLUMNS} FROM calendar_mirror_copies WHERE workspace_id = $1 ORDER BY created_at, id`,
      [workspaceId],
    );
    return result.rows.map(toCopy);
  },

  /** Records the copy before Google is called, so a lost answer is retried under the same event id. */
  async insertPendingCopy(workspaceId: string, reminderId: string, eventId: string): Promise<MirrorCopyRow> {
    const result = await connectorDatabase().query<CopyRow>(
      `INSERT INTO calendar_mirror_copies (workspace_id, kind, reminder_id, event_id)
       VALUES ($1, 'copy', $2, $3)
       RETURNING ${COPY_COLUMNS}`,
      [workspaceId, reminderId, eventId],
    );
    return toCopy(result.rows[0]!);
  },

  async insertIgnored(workspaceId: string, eventId: string, etag: string | null, eventUpdated: Date | null): Promise<void> {
    await connectorDatabase().query(
      `INSERT INTO calendar_mirror_copies (workspace_id, kind, event_id, etag, event_updated)
       VALUES ($1, 'ignored', $2, $3, $4)
       ON CONFLICT (workspace_id, event_id) DO UPDATE
       SET kind = 'ignored', reminder_id = NULL, etag = EXCLUDED.etag,
           event_updated = EXCLUDED.event_updated, updated_at = now()`,
      [workspaceId, eventId, etag, eventUpdated],
    );
  },

  async recordCopyWritten(copyId: string, write: CopyWrite): Promise<void> {
    await connectorDatabase().query(
      `UPDATE calendar_mirror_copies
       SET etag = $2, event_updated = $3, fingerprint = $4, pushed = $5::jsonb,
           series_start_local = $6::timestamp, shown = $7, rejected_fingerprint = NULL,
           last_error_code = NULL, updated_at = now()
       WHERE id = $1`,
      [
        copyId,
        write.etag,
        write.eventUpdated,
        write.fingerprint,
        write.pushed === null ? null : JSON.stringify(write.pushed),
        write.seriesStartLocal,
        write.shown,
      ],
    );
  },

  /** The bot removed the event because the reminder has no copy now (paused, failed, frequent). */
  async recordCopyHidden(copyId: string, fingerprint: string): Promise<void> {
    await connectorDatabase().query(
      `UPDATE calendar_mirror_copies
       SET shown = false, fingerprint = $2, pushed = NULL, series_start_local = NULL,
           rejected_fingerprint = NULL, last_error_code = NULL, updated_at = now()
       WHERE id = $1`,
      [copyId, fingerprint],
    );
  },

  /** Keeps what Google holds now without a write of the bot, e.g. after a person's edit was applied. */
  async recordCopySeen(copyId: string, etag: string | null, eventUpdated: Date | null): Promise<void> {
    await connectorDatabase().query(
      "UPDATE calendar_mirror_copies SET etag = $2, event_updated = $3, updated_at = now() WHERE id = $1",
      [copyId, etag, eventUpdated],
    );
  },

  async recordCopyRejected(copyId: string, fingerprint: string, errorCode: string): Promise<void> {
    await connectorDatabase().query(
      `UPDATE calendar_mirror_copies
       SET rejected_fingerprint = $2, last_error_code = $3, updated_at = now()
       WHERE id = $1`,
      [copyId, fingerprint, errorCode],
    );
  },

  /** Points a copy at the event that continues its series after a split in Google. */
  async moveCopyToEvent(copyId: string, eventId: string): Promise<void> {
    await connectorDatabase().query(
      "UPDATE calendar_mirror_copies SET event_id = $2, fingerprint = NULL, updated_at = now() WHERE id = $1",
      [copyId, eventId],
    );
  },

  /**
   * Before the calendar is removed for a disconnect: every copy counts as removed by the bot, so a
   * removal cut off halfway never reads as a person's deletes after the same account reconnects.
   */
  async hideAllCopies(workspaceId: string, fingerprint: string): Promise<void> {
    await connectorDatabase().query(
      `UPDATE calendar_mirror_copies
       SET shown = false, fingerprint = $2, pushed = NULL, series_start_local = NULL, updated_at = now()
       WHERE workspace_id = $1 AND kind = 'copy'`,
      [workspaceId, fingerprint],
    );
  },

  async deleteCopy(copyId: string): Promise<void> {
    await connectorDatabase().query("DELETE FROM calendar_mirror_copies WHERE id = $1", [copyId]);
  },

  /**
   * Counts for the model-facing status: reminders still waiting for their copy, and copies Google
   * refused. Frequent, paused and failed reminders have no copy and are not waiting.
   */
  async copyCounts(profile: CalendarMirrorProfile): Promise<{ failed: number; pending: number }> {
    const [reminders, copies] = await Promise.all([
      calendarMirrorCopyStore.mirrorReminders(profile),
      calendarMirrorCopyStore.copies(profile.workspaceId),
    ]);
    const settled = new Set(copies
      .filter((copy) => copy.reminderId !== null && ((copy.shown && copy.fingerprint !== null) || copy.rejectedFingerprint !== null))
      .map((copy) => copy.reminderId));
    const pending = reminders.filter((reminder) => (reminder.status === "active" || reminder.status === "leased")
      && reminder.recurrence?.unit !== "minutely" && reminder.recurrence?.unit !== "hourly"
      && !settled.has(reminder.id)).length;
    const failed = copies.filter((copy) => copy.kind === "copy" && copy.rejectedFingerprint !== null).length;
    return { failed, pending };
  },
};
