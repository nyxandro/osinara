/**
 * Minute dispatcher for application-managed proactive notifications.
 *
 * Export:
 * - `reminderDispatchSchedule`: reminders, the bot's questions about a timezone a waiting reminder
 *   needs (#451), expired-session retention, workspace cleanup, physical cleanup of memory whose
 *   soft-delete recovery window has elapsed, and cancellation of Telegram approvals nobody
 *   confirmed in time, and erasure of background task records older than thirty days (#519); and
 *   erasure of the resend offers of broken answers a day after they expire (#589). Their notices have
 *   a schedule of their own (`answer-resend-notices.ts`).
 * - Records a completed cycle for external monitoring; a failed cycle records nothing. The approval
 *   sweep runs beside that cycle, admitted while a deploy drains, as before.
 */
import type { RuntimeSchedule } from "../runtime/scheduler.js";

import { dispatchDueReminders } from "../lib/reminders/reminder-dispatcher.js";
import { productionTimezoneFollowups } from "../lib/reminders/reminder-timezone-followup.js";
import { purgeSoftDeletedMemory } from "../lib/memory-retention.js";
import { deleteExpiredSessions } from "../lib/sessions/session-retention.js";
import { privateQuestionStore } from "../lib/private-questions/private-question-repository.js";
import { deleteOrphanedWorkspaces } from "../lib/workspaces/workspace-deletion.js";
import { withRuntimeAdmission } from "../lib/runtime-maintenance.js";
import { withScheduleHeartbeat } from "../lib/schedule-heartbeat.js";
import { backgroundTaskRepository } from "../lib/background-tasks/background-task-repository.js";
import { answerResendRepository } from "../lib/answer-resend/answer-resend-repository.js";

// Background task records erased per minute: a few tasks a day leave no backlog.
const BACKGROUND_TASK_PURGE_BATCH = 100;

export function reminderDispatchSchedule(input: {
  /** Cancels the approvals that outlived the confirmation window (`createApprovalTimeoutResolver`). */
  readonly resolveTimedOutApprovals: (now: Date) => Promise<number>;
}): RuntimeSchedule {
  return {
    cron: "* * * * *",
    name: "reminder-dispatch",
    run({ waitUntil }) {
      waitUntil(withRuntimeAdmission("ordinary", () => withScheduleHeartbeat("reminder-dispatch", async () => {
        const results = await Promise.allSettled([
          dispatchDueReminders(), productionTimezoneFollowups.dispatch(new Date()), deleteExpiredSessions(),
          deleteOrphanedWorkspaces(), purgeSoftDeletedMemory(new Date()),
          // A private question and its answer live a day (#467).
          privateQuestionStore.eraseExpired(new Date()),
          // A background task's record, messages and events live thirty days (#519).
          backgroundTaskRepository.purgeOld(new Date(), BACKGROUND_TASK_PURGE_BATCH),
          // Offers of broken answers a day past their expiry, with their answers (#589).
          answerResendRepository.purgeExpired(),
        ]);
        const failed = results.find(result => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      })));
      // An unanswered approval freezes its chat; its cancellation is admitted while a deploy drains.
      waitUntil(withRuntimeAdmission("callback", () => input.resolveTimedOutApprovals(new Date())));
    },
  };
}
