/**
 * What a wake-up in the conversation may change in a schedule (#618).
 *
 * Exports:
 * - `requireWakeupScheduleUpdate`: refuses what a wake-up turn may not change, and says whether the time it set
 *   waits for its own run's completion.
 * - `requireNoScheduleCreatedFromWakeup`, `requireOwnScheduleFromWakeup`: a wake-up creates no schedule and touches
 *   none but its own.
 *
 * Key constructs:
 * - The person's assignment and limits (`userRequest`) change only in a turn with the person: a wake-up reads untrusted
 *   mail and pages, and the owner accepted acting without confirmations only within what the person asked. For the
 *   same reason a wake-up creates no new schedule (whose assignment it would write) and changes no other one.
 * - A next check set on the last allowed run is refused unless the limit goes up with it: the run's completion would
 *   end the schedule and silently drop the time.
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

function foreignSchedule(): AppError {
  return new AppError(
    "AGENT_SCHEDULE_WAKEUP_FOREIGN_SCHEDULE",
    "Из пробуждения меняется только его собственное расписание. Другие расписания меняет человек в разговоре",
  );
}

export function requireNoScheduleCreatedFromWakeup(wakeupScheduleId: string | undefined): void {
  if (wakeupScheduleId === undefined) return;
  throw new AppError(
    "AGENT_SCHEDULE_WAKEUP_CREATE_FORBIDDEN",
    "Из пробуждения новые расписания не создаются: перенесите своё через nextRunAt или спросите человека",
  );
}

export function requireOwnScheduleFromWakeup(wakeupScheduleId: string | undefined, id: string): void {
  if (wakeupScheduleId !== undefined && wakeupScheduleId !== id) throw foreignSchedule();
}

export function requireWakeupScheduleUpdate(input: {
  readonly id: string;
  readonly maxRuns: number | null | undefined;
  readonly nextRunAt: Date | undefined;
  readonly now: Date;
  readonly recurrence: AgentScheduleInputRecurrence | undefined;
  readonly schedule: {
    readonly completedRuns: number;
    /** Its server check goes on after this run, so a one-time day does not end it (#638). */
    readonly hasCheck: boolean;
    readonly maxRuns: number | null;
    readonly recurrenceKind: AgentScheduleRecurrenceKind;
    readonly status: string;
  };
  readonly userRequest: string | undefined;
  readonly wakeupScheduleId: string;
}): { readonly deferNextRun: boolean } {
  if (input.id !== input.wakeupScheduleId) throw foreignSchedule();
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
  if (!input.schedule.hasCheck && (input.recurrence?.kind ?? input.schedule.recurrenceKind) === "once") {
    throw new AppError(
      "AGENT_SCHEDULE_WAKEUP_ONCE_ENDS",
      "Однократное пробуждение заканчивается этим запуском. Чтобы продолжить дело, передайте вместе с nextRunAt " +
        "повторяющийся recurrence и maxRuns",
    );
  }
  const deferNextRun = input.schedule.status === "leased";
  const limit = input.maxRuns === undefined ? input.schedule.maxRuns : input.maxRuns;
  // The running run is counted at its completion: a limit it reaches leaves no run for the time set here.
  if (deferNextRun && limit !== null && input.schedule.completedRuns + 1 >= limit) {
    throw new AppError(
      "AGENT_SCHEDULE_WAKEUP_NO_RUNS_LEFT",
      "Это последний разрешённый запуск: следующая проверка не состоится. Чтобы продолжить дело, передайте вместе " +
        "с nextRunAt больший maxRuns (до 100)",
    );
  }
  return { deferNextRun };
}
