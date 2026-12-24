/**
 * What a separate scenario run may change in its own schedule when it is asked about a long silence (#638).
 *
 * Exports:
 * - `IDLE_REVIEW_FIELDS`: what such a run may change at all.
 * - `requireIdleReviewUpdate`: refuses a change that is not one of the choices of the question.
 *
 * Such a run reads letters and pages somebody else wrote, so outside the question it may only pause itself (#637). The
 * question is about the schedule's own usefulness, and its choices cannot be turned to harm: run more rarely, let the server
 * look into the mail, or look for something else there. The task, a script and other schedules still change only in a turn with a person.
 */
import type { PoolClient } from "pg";

import type { AgentScheduleRecurrence } from "../agent-schedules/agent-schedule-record.js";
import { AppError } from "../app-error.js";
import type { ScheduleCheckSpec } from "./schedule-check-contract.js";

export const IDLE_REVIEW_FIELDS: ReadonlySet<string> = new Set(["check", "nextRunAt", "recurrence"]);

const DAY_MINUTES = 1_440;

function needsPerson(): AppError {
  return new AppError(
    "AGENT_SCHEDULE_CHANGE_NEEDS_PERSON",
    "Запуск без человека меняет своё расписание, только когда его спросили о долгом молчании (idle_review), и только так: реже запускаться " +
      "(recurrence вместе с nextRunAt), поручить серверу проверку почты или поправить её поиск (check с mail). Остальное человек просит в чате: сообщите в итоге, что нужно поменять",
    { isExpectedRefusal: true },
  );
}

/** Roughly how often a rhythm comes, for telling a rarer one. */
function periodMinutes(recurrence: AgentScheduleRecurrence): number {
  switch (recurrence.kind) {
    case "once": return Number.POSITIVE_INFINITY;
    case "minutely": return recurrence.interval;
    case "hourly": return recurrence.interval * 60;
    case "daily": return recurrence.interval * DAY_MINUTES;
    case "weekly": return (recurrence.interval * 7 * DAY_MINUTES) / recurrence.daysOfWeek.length;
    case "monthly": return recurrence.interval * 30 * DAY_MINUTES;
    case "yearly": return recurrence.interval * 365 * DAY_MINUTES;
  }
}

export async function requireIdleReviewUpdate(
  client: Pick<PoolClient, "query">,
  input: {
    readonly changedFields: readonly string[];
    readonly check: ScheduleCheckSpec | null | undefined;
    readonly current: AgentScheduleRecurrence;
    /** The server looks into the mail for it already: the search may change alone. */
    readonly looksIntoMail: boolean;
    readonly nextRunAt: Date | undefined;
    readonly recurrence: AgentScheduleRecurrence | undefined;
    readonly run: { readonly runId: string; readonly scheduleId: string };
    readonly scheduleId: string;
  },
): Promise<void> {
  const allowed = input.changedFields.every((field) => IDLE_REVIEW_FIELDS.has(field));
  if (!allowed || input.run.scheduleId !== input.scheduleId || input.check === null || input.check?.kind === "script") throw needsPerson();
  const asked = await client.query(
    "SELECT 1 FROM agent_schedule_runs WHERE id = $1 AND schedule_id = $2 AND status = 'running' AND idle_review",
    [input.run.runId, input.scheduleId],
  );
  if (asked.rowCount !== 1) throw needsPerson();
  const rhythmStays = input.recurrence === undefined && input.nextRunAt === undefined;
  if (input.looksIntoMail && input.check !== undefined && (rhythmStays ||
    (input.recurrence !== undefined && input.nextRunAt !== undefined && periodMinutes(input.recurrence) >= periodMinutes(input.current)))) return;
  if (input.recurrence === undefined || input.nextRunAt === undefined || periodMinutes(input.recurrence) <= periodMinutes(input.current)) {
    throw new AppError(
      "AGENT_SCHEDULE_IDLE_REVIEW_NOT_RARER",
      "Из этого запуска расписание можно сделать только реже: передайте recurrence с более редким ритмом и nextRunAt с UTC offset. Вместе с check подходит " +
        "{\"kind\":\"monthly\",\"interval\":1} и nextRunAt через месяц",
    );
  }
}
