/**
 * Minute dispatcher of the notices for answers whose Telegram send broke (#589).
 *
 * Export:
 * - `answerResendNoticesSchedule`: sends the due notices with the "send again" button.
 *
 * A schedule of its own: the scheduler skips a schedule's next minute while any of its work runs, and
 * with Telegram unreachable these sends wait out their timeouts. Inside the reminder dispatcher they
 * would hold the reminders back with them.
 */
import type { RuntimeSchedule } from "../runtime/scheduler.js";

import { dispatchAnswerResendNotices } from "../lib/answer-resend/answer-resend-notices.js";
import { withRuntimeAdmission } from "../lib/runtime-maintenance.js";

export function answerResendNoticesSchedule(): RuntimeSchedule {
  return {
    cron: "* * * * *",
    name: "answer-resend-notices",
    run({ waitUntil }) {
      waitUntil(withRuntimeAdmission("ordinary", () => dispatchAnswerResendNotices()));
    },
  };
}
