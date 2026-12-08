/**
 * Reminders as an external calendar sees and changes them (#596).
 *
 * Exports, the core's own: `listRemindersForExternalCopies`, `deleteReminderFromExternal`, `applyExternalEdit`,
 * `createReminderFromExternalEvent`, and their types; `reminderPlainText`, a reminder's text without markup;
 * `REMINDER_CONTENT_MAX_LENGTH` and `REMINDER_RECURRENCE_INTERVAL_MAX`, the limits a reminder made from outside
 * keeps. The writes take the connector's transaction, so its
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
export { REMINDER_CONTENT_MAX_LENGTH, REMINDER_RECURRENCE_INTERVAL_MAX } from "../../lib/reminders/reminder-config.js";
export { reminderPlainText } from "../../lib/reminders/reminder-plain-text.js";
export type {
  ReminderRecord,
  ReminderRecurrence,
  ReminderRecurrenceUnit,
  ReminderStatus,
} from "../../lib/reminders/reminder-record.js";
