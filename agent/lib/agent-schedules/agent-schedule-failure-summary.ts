/**
 * What the owner reads when a run by schedule failed.
 *
 * Exports:
 * - `ScheduleFailure`: the facts of one failed run.
 * - `scheduleFailureSummary`: the run, the reason, whether it may be started again and when the next one is.
 *
 * Key constructs:
 * - Failures of every schedule come to the owner alone, so another member's personal scenario stays unnamed: its title
 *   says what that person asked for.
 * - An answer that may have reached the chat is said first, whatever the code: starting the run again would send it twice.
 */
import type { AgentScheduleExecutionContext } from "./agent-schedule-record.js";

const MODEL_SILENT_CODES: ReadonlySet<string> = new Set([
  "AGENT_MODEL_FIRST_CHUNK_TIMEOUT", "AGENT_MODEL_STREAM_TIMEOUT", "AGENT_MODEL_TEMPORARILY_UNAVAILABLE",
]);
const MODEL_CODE_PREFIX = "AGENT_MODEL_";
const DELIVERY_CODE_PREFIX = "AGENT_TELEGRAM_FINAL_DELIVERY_";
const STEP_LIMIT_CODE = "AGENT_TURN_MODEL_STEP_LIMIT_EXCEEDED";

const NOTHING_DONE = "Агент ничего не успел сделать, можно запустить заново.";
const MAYBE_DONE = "Часть работы могла быть сделана: проверьте это, прежде чем запускать заново.";

export interface ScheduleFailure {
  /** The answer's sending had begun, and its end is not known. */
  readonly answerMayHaveArrived: boolean;
  readonly errorCode: string;
  readonly executionContext: AgentScheduleExecutionContext;
  /** `null` when the schedule has no further runs. */
  readonly nextRunAt: Date | null;
  readonly paused: boolean;
  readonly timezone: string;
  /** `null` when the owner may not read it. */
  readonly title: string | null;
  readonly toolCalled: boolean;
  /** An update of the application was waiting for the run to end. */
  readonly updateWaiting: boolean;
}

/** The reason and what it means for starting the run again. */
function reason(failure: ScheduleFailure): string {
  const { errorCode } = failure;
  if (failure.answerMayHaveArrived) {
    return "Telegram не подтвердил, что ответ дошёл. Проверьте чат, прежде чем запускать заново.";
  }
  if (errorCode.startsWith(DELIVERY_CODE_PREFIX)) {
    return "работа сделана, но отправить ответ в Telegram не удалось. Запускайте заново, только если её можно повторить.";
  }
  const again = failure.toolCalled ? MAYBE_DONE : NOTHING_DONE;
  if (MODEL_SILENT_CODES.has(errorCode)) {
    return `${failure.updateWaiting ? "модель не отвечала, а ждать её помешало обновление бота" : "модель так и не ответила"}. ${again}`;
  }
  if (errorCode.startsWith(MODEL_CODE_PREFIX)) return `модель не смогла выполнить запрос. ${again}`;
  if (errorCode === STEP_LIMIT_CODE) return `понадобилось слишком много шагов. ${again}`;
  return `внутренняя ошибка бота. ${again}`;
}

function nextRun(failure: ScheduleFailure): string {
  if (failure.nextRunAt === null) return "Больше запусков по расписанию нет.";
  if (failure.paused) return "Расписание на паузе.";
  const time = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short", timeZone: failure.timezone })
    .format(failure.nextRunAt);
  return `Следующий запуск по расписанию: ${time}.`;
}

export function scheduleFailureSummary(failure: ScheduleFailure): string {
  const wakeup = failure.executionContext === "conversation";
  const name = failure.title === null
    ? wakeup ? "Личное пробуждение участника семьи" : "Личный сценарий участника семьи"
    : `${wakeup ? "Пробуждение" : "Сценарий"} «${failure.title}»`;
  return `${name} не ${wakeup ? "завершено" : "завершён"}: ${reason(failure)} ${nextRun(failure)}`;
}
