/**
 * Minute cycle of the checks the server makes for schedules without the model.
 *
 * Export:
 * - `agentScheduleCheckDispatchSchedule`: looks into the mail and runs the scripts whose time came; the agent is woken only
 *   by what a check finds.
 * - Records a completed cycle for external monitoring; a failed cycle records nothing.
 */
import type { ScheduledChatStart } from "../lib/agent-schedules/agent-schedule-dispatcher.js";
import { withRuntimeAdmission } from "../lib/runtime-maintenance.js";
import { dispatchDueScheduleChecks } from "../lib/schedule-checks/schedule-check-cycle.js";
import type { ScriptCheckRunner } from "../lib/schedule-checks/schedule-check-script.js";
import { withScheduleHeartbeat } from "../lib/schedule-heartbeat.js";
import type { RuntimeSchedule } from "../runtime/scheduler.js";

export function agentScheduleCheckDispatchSchedule(
  dependencies: { readonly runScript: ScriptCheckRunner; readonly startInChat: ScheduledChatStart },
): RuntimeSchedule {
  return {
    cron: "* * * * *",
    name: "agent-schedule-check-dispatch",
    run({ waitUntil }) {
      waitUntil(withRuntimeAdmission(
        "ordinary",
        () => withScheduleHeartbeat("agent-schedule-check-dispatch", () => dispatchDueScheduleChecks(dependencies)),
      ));
    },
  };
}
