/**
 * Whether a written reminder shows in the person's external calendar (#596).
 *
 * Exports:
 * - `createReminderCopyField`: `{ calendarCopy }` answered by the one loaded connector with the `reminderCopy`
 *   slot, or nothing without one; for tests.
 * - `reminderCopyField`: the same over the loaded connectors.
 *
 * It is read after the reminder is written. A failure must not turn a written reminder into a failed call,
 * which the model could repeat as a second reminder: it is logged and reported as `unknown`, about which the
 * model promises nothing. The loader refuses a second connector with the slot.
 */
import { LOADED_CONNECTORS, type LoadedConnector } from "../../connectors/loaded-connectors.js";
import { errorCauseFields } from "../error-cause.js";
import type { ReminderRecord } from "./reminder-record.js";

type ReminderCopyField = (
  auth: { readonly familyId: string; readonly userId: string },
  reminder: Pick<ReminderRecord, "recurrence" | "scope" | "status">,
) => Promise<{ calendarCopy?: string }>;

export function createReminderCopyField(loaded: readonly LoadedConnector[]): ReminderCopyField {
  const provider = loaded.find(({ runtime }) => runtime.reminderCopy !== undefined);
  return async (auth, reminder) => {
    if (provider === undefined) return {};
    try {
      return { calendarCopy: await provider.runtime.reminderCopy!(auth, reminder) };
    } catch (error) {
      console.error(JSON.stringify({
        code: "AGENT_CONNECTOR_REMINDER_COPY_FAILED", connector: provider.declaration.name, ...errorCauseFields(error),
      }));
      return { calendarCopy: "unknown" };
    }
  };
}

export const reminderCopyField = createReminderCopyField(LOADED_CONNECTORS);
