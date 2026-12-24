/**
 * A schedule's check as the model sets it (#638).
 *
 * Exports:
 * - `scheduleCheckField`: the `check` field of `manage_agent_schedule`.
 * - `readScheduleCheck`: the field as a check, null to take the check away, or undefined when it is not given.
 * - `requireOwnDay`: what the schedule's own day may be while the server checks for it.
 * - `SCHEDULE_CHECK_EXAMPLES`: calls the refusals show.
 *
 * Key constructs:
 * - One flat object with either `mail` or `script`: a union of shapes is refused by the model hub at the root and read
 *   poorly by a small model, so two filled fields are refused with an example instead of guessing between them.
 * - With a check the schedule's own rhythm is when the agent looks itself, once a day at most and at least once a month.
 *   A quick rhythm left beside a check would go on starting the model each time, which the check is there to end; a watch
 *   without a day would run unnoticed forever.
 */
import { z } from "zod";

import type { AgentScheduleRecurrence } from "../agent-schedules/agent-schedule-record.js";
import { AppError } from "../app-error.js";
import { requireOnlyFields } from "../tool-input-validation.js";
import {
  SCHEDULE_CHECK_MAX_INTERVAL_MINUTES,
  SCHEDULE_CHECK_MIN_INTERVAL_MINUTES,
  SCHEDULE_CHECK_OWN_DAY_MAX_DAYS,
  SCHEDULE_CHECK_QUERY_MAX_LENGTH,
  SCHEDULE_CHECK_SCRIPT_MAX_LENGTH,
  type ScheduleCheckSpec,
} from "./schedule-check-contract.js";

const INPUT_ERROR_CODE = "AGENT_SCHEDULE_CHECK_INPUT_INVALID";
const DAY_MILLISECONDS = 24 * 60 * 60_000;
/** The same date a month later may come at a later hour than now. */
const LATER_HOUR_MILLISECONDS = 23 * 60 * 60_000;
const DAYS_IN_PERIOD = { daily: 1, monthly: 31, weekly: 7 } as const;

const MAIL_EXAMPLE = { everyMinutes: 5, mail: "from:support@shop.ru OR subject:\"заказ 4512\"" };
const SCRIPT_EXAMPLE = { everyMinutes: 30, script: "page=$(curl -fsS https://example.com/status) || exit 1; grep -o 'Доставлен' <<< \"$page\" || true" };

export const SCHEDULE_CHECK_EXAMPLES = { mail: MAIL_EXAMPLE, script: SCRIPT_EXAMPLE } as const;

export const scheduleCheckField = z.object({
  everyMinutes: z.number().int().min(SCHEDULE_CHECK_MIN_INTERVAL_MINUTES).max(SCHEDULE_CHECK_MAX_INTERVAL_MINUTES)
    .describe("How often the server looks."),
  mail: z.string().max(SCHEDULE_CHECK_QUERY_MAX_LENGTH).optional()
    .describe("A mail search without dates: a new letter that matches starts the run."),
  script: z.string().max(SCHEDULE_CHECK_SCRIPT_MAX_LENGTH).optional()
    .describe("Bash that prints nothing until the event and a short report once it happens."),
}).strict().nullable().describe(
  "The server looks without you and starts the run only on a find: exactly one of mail or script. recurrence and firstRunAt/nextRunAt " +
    "are then the day you look yourself anyway: daily or rarer, a month ahead at most. null takes the check away.",
);

function invalid(message: string): never {
  throw new AppError(INPUT_ERROR_CODE, `${message}. Примеры check: ${JSON.stringify(MAIL_EXAMPLE)} или ${JSON.stringify(SCRIPT_EXAMPLE)}`);
}

function filled(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function readScheduleCheck(raw: unknown): ScheduleCheckSpec | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (typeof raw !== "object" || Array.isArray(raw)) invalid("Поле check должно быть объектом или null");
  const check = raw as Record<string, unknown>;
  requireOnlyFields(check, ["everyMinutes", "mail", "script"], "check", INPUT_ERROR_CODE);
  const { everyMinutes, mail, script } = check;
  if (typeof everyMinutes !== "number" || !Number.isInteger(everyMinutes) ||
    everyMinutes < SCHEDULE_CHECK_MIN_INTERVAL_MINUTES || everyMinutes > SCHEDULE_CHECK_MAX_INTERVAL_MINUTES) {
    invalid(`Поле check.everyMinutes — целое число минут от ${SCHEDULE_CHECK_MIN_INTERVAL_MINUTES} до ${SCHEDULE_CHECK_MAX_INTERVAL_MINUTES}`);
  }
  if (filled(mail) === filled(script)) invalid("В check нужно ровно одно из двух: mail (поиск по почте) или script (Bash)");
  const spec = filled(mail)
    ? { condition: mail.trim(), everyMinutes, kind: "mail" as const, limit: SCHEDULE_CHECK_QUERY_MAX_LENGTH }
    : { condition: script as string, everyMinutes, kind: "script" as const, limit: SCHEDULE_CHECK_SCRIPT_MAX_LENGTH };
  if (spec.condition.length > spec.limit) {
    invalid(`Поле check.${spec.kind} не длиннее ${spec.limit} символов${spec.kind === "script" ? "; длинный скрипт положите в файл рабочей папки и вызовите его" : ""}`);
  }
  return { condition: spec.condition, everyMinutes, kind: spec.kind };
}

export function requireOwnDay(recurrence: AgentScheduleRecurrence, ownDay: Date, now: Date): void {
  const kind = recurrence.kind;
  const rare = kind === "once" || ((kind === "daily" || kind === "weekly" || kind === "monthly") &&
    recurrence.interval * DAYS_IN_PERIOD[kind] <= SCHEDULE_CHECK_OWN_DAY_MAX_DAYS);
  if (!rare) {
    throw new AppError(
      INPUT_ERROR_CODE,
      `С полем check собственный ритм (recurrence) — это день, когда вы смотрите сами: раз в день или реже, но не реже раза в ${SCHEDULE_CHECK_OWN_DAY_MAX_DAYS} день. ` +
        "Частоту проверок сервера задаёт check.everyMinutes. Для постоянного слежения подходит {\"kind\":\"monthly\",\"interval\":1}, " +
        "для слежения до срока — {\"kind\":\"once\"} с датой этого срока",
    );
  }
  if (ownDay.getTime() > now.getTime() + SCHEDULE_CHECK_OWN_DAY_MAX_DAYS * DAY_MILLISECONDS + LATER_HOUR_MILLISECONDS) {
    throw new AppError(
      INPUT_ERROR_CODE,
      `С полем check следующий собственный запуск (firstRunAt или nextRunAt) — не дальше ${SCHEDULE_CHECK_OWN_DAY_MAX_DAYS} дней от сегодня: в этот день вы проверяете, нужно ли слежение`,
    );
  }
}
