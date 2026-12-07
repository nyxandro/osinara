/**
 * Reminders as an external calendar sees and changes them (#596).
 *
 * Exports, the core's own: `listRemindersForExternalCopies`, `deleteReminderFromExternal`, `applyExternalEdit`,
 * `createReminderFromExternalEvent`, and their types. The writes take the connector's transaction, so its
 * record of the handled event commits together with the reminder; each is audited with the connector's
 * `source` label.
 */
export {
  applyExternalEdit,
  createReminderFromExternalEvent,
  deleteReminderFromExternal,
  type ExternalCopyScope,
  type ExternalCreateResult,
  type ExternalDeleteResult,
  type ExternalEdit,
  type ExternalEditResult,
  type ExternalRecurrence,
  type ExternalSchedule,
  listRemindersForExternalCopies,
  type QuietHours,
  type ReminderForExternalCopy,
} from "../../lib/reminders/reminder-external-changes.js";
export type { ReminderRecurrence, ReminderRecurrenceUnit, ReminderStatus } from "../../lib/reminders/reminder-record.js";
