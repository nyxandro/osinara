/**
 * When a schedule runs next and in what rhythm, in its own clock, as the agent reads it (#623).
 *
 * Exports:
 * - `describeScheduleRhythm`: the recurrence in words, or null for a one-time schedule.
 * - `ScheduleTimingInput`, `ScheduleTiming`, `scheduleTiming`: the next run and the rhythm after it.
 *
 * Key construct:
 * - While a wake-up runs, `next_run_at` still holds the time of that very run, and the check it has set for itself
 *   waits apart in `requested_next_run_at` (#618). Shown as is, the old time went to the person as the next check. A
 *   running schedule therefore names the time it was given, or none at all: its rhythm says when the next run comes.
 */
import { localScheduledTime } from "../scheduling/local-time.js";
import type { AgentScheduleRecurrence, AgentScheduleStatus } from "./agent-schedule-record.js";

const ISO_WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
const UNITS = { daily: "day", hourly: "hour", minutely: "minute", monthly: "month", weekly: "week", yearly: "year" } as const;

const SHORTEST_MONTH_DAYS = 28;

/** The rhythm counts from its first day, so a month or a year without that day runs on its last one. */
function monthDay(date: string): string {
  const day = Number(date.slice(8));
  return day > SHORTEST_MONTH_DAYS ? `day ${day} (the last day of a shorter month)` : `day ${day}`;
}

function yearDay(date: string): string {
  const day = date.slice(5);
  return day === "02-29" ? `${day} (02-28 in a common year)` : day;
}

/** `anchorLocal` is the moment the rhythm counts from in the schedule's timezone: `YYYY-MM-DD HH:MM`. */
export function describeScheduleRhythm(
  recurrence: AgentScheduleRecurrence,
  anchorLocal: string,
  timezone: string,
): string | null {
  if (recurrence.kind === "once") return null;
  const [date, time] = anchorLocal.split(" ") as [string, string];
  const { interval, kind } = recurrence;
  const every = interval === 1 ? `every ${UNITS[kind]}` : `every ${interval} ${UNITS[kind]}s`;
  if (kind === "minutely" || kind === "hourly") {
    return kind === "minutely" && interval === 1 ? every : `${every}, counted from ${anchorLocal} ${timezone}`;
  }
  const day = kind === "weekly"
    ? ` on ${[...recurrence.daysOfWeek].sort((left, right) => left - right).map((value) => ISO_WEEKDAYS[value - 1]).join(", ")}`
    : kind === "monthly" ? ` on ${monthDay(date)}` : kind === "yearly" ? ` on ${yearDay(date)}` : "";
  return `${every}${day} at ${time} ${timezone}${interval === 1 ? "" : `, counted from ${date}`}`;
}

export interface ScheduleTimingInput {
  nextRunAt: Date;
  recurrence: AgentScheduleRecurrence;
  requestedNextRunAt: Date | null;
  rhythmAnchorLocal: string;
  status: AgentScheduleStatus;
  timezone: string;
}

export interface ScheduleTiming {
  /** Both absent while a run is going that has set no time for the next one. */
  nextRunAt?: Date;
  nextRunAtLocal?: string;
  /** Absent for a one-time schedule. */
  repeats?: string;
}

export function scheduleTiming(input: ScheduleTimingInput): ScheduleTiming {
  const nextRunAt = input.requestedNextRunAt ?? input.nextRunAt;
  const known = input.status !== "leased" || input.requestedNextRunAt !== null;
  const repeats = describeScheduleRhythm(input.recurrence, input.rhythmAnchorLocal, input.timezone);
  return {
    ...(known ? { nextRunAt, nextRunAtLocal: localScheduledTime(nextRunAt.toISOString(), input.timezone) } : {}),
    ...(repeats === null ? {} : { repeats }),
  };
}
