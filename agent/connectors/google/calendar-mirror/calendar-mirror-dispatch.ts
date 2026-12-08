/**
 * Minute schedule of the reminder ↔ Google Calendar mirror.
 *
 * Export:
 * - `calendarMirrorDispatchSchedule`: every minute, each connected Google profile takes in the
 *   person's calendar edits and writes the reminders out. A cycle still running skips the minute; the
 *   core runs the cycle under the release's gate and reports its heartbeat `calendar-mirror`.
 */
import type { ConnectorSchedule } from "../../host/contract.js";

import { reconcileCalendarMirrors } from "./calendar-mirror-reconciler.js";
import { productionReconcilerDependencies } from "./calendar-mirror-runtime.js";

export function calendarMirrorDispatchSchedule(): ConnectorSchedule {
  return {
    cron: "* * * * *",
    name: "calendar-mirror",
    run: () => reconcileCalendarMirrors(productionReconcilerDependencies(), new Date()),
  };
}
