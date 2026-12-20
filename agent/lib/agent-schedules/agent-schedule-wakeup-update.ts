/**
 * What a wake-up in the conversation may change in a schedule (#618).
 *
 * Export:
 * - `requireWakeupScheduleUpdate`: refuses what a wake-up turn may not change, and says whether the time it set
 *   waits for its own run's completion.
 *
 * Key constructs:
 * - The person's assignment and limits (`userRequest`) change only in a turn with the person: a wake-up reads untrusted
 *   mail and pages, and the owner accepted acting without confirmations only within what the person asked.
 * - The next check comes no sooner than in five minutes, a new rhythm comes with the time it counts from, and a
 *   one-time wake-up goes on only by becoming a repeating one: it ends with its single run otherwise.
 * - While the wake-up's own run is going, the time it set is kept apart (`requested_next_run_at`): the run's
 *   completion plans the schedule again and takes that time instead of the rhythm's.
 */
import { AppError } from "../app-error.js";
import { AGENT_SCHEDULE_WAKEUP_MIN_INTERVAL_MILLISECONDS } from "./agent-schedule-config.js";
import type { AgentScheduleRecurrenceKind } from "./agent-schedule-record.js";
import type { AgentScheduleInputRecurrence } from "./agent-schedule-validation.js";

const MINUTE_MILLISECONDS = 60_000;

function tooSoon(): AppError {
  return new AppError(
    "AGENT_SCHEDULE_NEXT_RUN_TOO_SOON",
    "Следующую проверку из пробуждения можно назначить не раньше чем через 5 минут. " +
      "Передайте nextRunAt позже, с UTC offset, например 2026-12-21T10:00:00+03:00",
  );
}

export function requireWakeupScheduleUpdate(input: {
  readonly id: string;
  readonly nextRunAt: Date | undefined;
  readonly now: Date;
  readonly recurrence: AgentScheduleInputRecurrence | undefined;
  readonly schedule: { readonly recurrenceKind: AgentScheduleRecurrenceKind; readonly status: string };
  readonly userRequest: string | undefined;
  readonly wakeupScheduleId: string;
}): { readonly deferNextRun: boolean } {
  if (input.userRequest !== undefined) {
    throw new AppError(
      "AGENT_SCHEDULE_WAKEUP_REQUEST_READ_ONLY",
      "Поручение и границы задаёт человек: из пробуждения их не поменять. Если нужно решение человека — спросите его",
    );
  }
  if (input.recurrence !== undefined && input.nextRunAt === undefined) {
    throw new AppError(
      "AGENT_SCHEDULE_WAKEUP_RECURRENCE_NEEDS_NEXT_RUN",
      "Новый ритм из пробуждения задаётся вместе с временем следующей проверки (nextRunAt): от него пойдёт отсчёт",
    );
  }
  if (input.recurrence?.kind === "minutely" &&
    input.recurrence.interval * MINUTE_MILLISECONDS < AGENT_SCHEDULE_WAKEUP_MIN_INTERVAL_MILLISECONDS) {
    throw tooSoon();
  }
  if (input.nextRunAt === undefined) return { deferNextRun: false };
  if (input.nextRunAt.getTime() < input.now.getTime() + AGENT_SCHEDULE_WAKEUP_MIN_INTERVAL_MILLISECONDS) throw tooSoon();
  if ((input.recurrence?.kind ?? input.schedule.recurrenceKind) === "once") {
    throw new AppError(
      "AGENT_SCHEDULE_WAKEUP_ONCE_ENDS",
      "Однократное пробуждение заканчивается этим запуском. Чтобы продолжить дело, передайте вместе с nextRunAt " +
        "повторяющийся recurrence и maxRuns",
    );
  }
  return { deferNextRun: input.schedule.status === "leased" && input.wakeupScheduleId === input.id };
}
