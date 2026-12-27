/**
 * The server's questions about schedules that have long brought the person nothing (#638).
 *
 * Export:
 * - `scheduleIdleNoticesSchedule`: sends the questions the agent did not ask itself.
 *
 * Nothing about such a question is urgent, so it goes a few times an hour and apart from the schedules' own dispatchers:
 * with Telegram unreachable its sends wait out their timeouts.
 */
import { withRuntimeAdmission } from "../lib/runtime-maintenance.js";
import { dispatchIdleNotices } from "../lib/schedule-checks/schedule-idle-notices.js";
import type { RuntimeSchedule } from "../runtime/scheduler.js";

export function scheduleIdleNoticesSchedule(): RuntimeSchedule {
  return {
    cron: "*/15 * * * *",
    name: "schedule-idle-notices",
    run({ waitUntil }) {
      waitUntil(withRuntimeAdmission("ordinary", () => dispatchIdleNotices()));
    },
  };
}
