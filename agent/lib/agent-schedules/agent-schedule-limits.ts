/** Shared validation and state guards for delivery limits and deferred pause. */
import { z } from "zod";
import { AppError } from "../app-error.js";
import type { AgentScheduleUpdateInput } from "./agent-schedule-repository.js";
import type { AgentScheduleRecurrenceKind } from "./agent-schedule-record.js";

// PostgreSQL integer storage boundary; no application-specific quota is imposed.
export const AGENT_SCHEDULE_MAX_RUNS = 2_147_483_647;
export const agentScheduleMaxRunsSchema = z.number().int().min(1).max(AGENT_SCHEDULE_MAX_RUNS).nullable();

export function requireAgentScheduleMaxRuns(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  const parsed = agentScheduleMaxRunsSchema.safeParse(value);
  if (!parsed.success) throw new AppError("AGENT_SCHEDULE_LIMIT_INVALID",
    `Количество выполнений должно быть целым числом от 1 до ${AGENT_SCHEDULE_MAX_RUNS}; null снимает ограничение`);
  return parsed.data;
}

/** A one-time schedule runs once, unless the server checks for it: a find starts runs before its day (#638). */
export function requireScheduleLimitConsistency(
  maxRuns: number | null, completedRuns: number, schedule: { readonly hasCheck: boolean; readonly kind: AgentScheduleRecurrenceKind },
): void {
  if (maxRuns !== null && (maxRuns < completedRuns || (schedule.kind === "once" && !schedule.hasCheck && maxRuns !== 1))) {
    throw new AppError("AGENT_SCHEDULE_LIMIT_INVALID",
      "Лимит не может быть меньше уже выполненного количества; для однократного расписания допустимо только одно выполнение");
  }
}

export function requireScheduleLimitRemaining(maxRuns: number | null, completedRuns: number): void {
  if (maxRuns !== null && completedRuns >= maxRuns) throw new AppError("AGENT_SCHEDULE_LIMIT_REACHED",
    "Расписание уже выполнило заданное количество раз. Увеличьте или снимите лимит перед возобновлением");
}

// What a wake-up turn may adjust in its own schedule while that schedule is still leased by the turn (#618): the
// check, the state of the task, its next check and rhythm, and its run limit. The person's assignment
// (`userRequest`) is not among them: a wake-up never changes it (`agent-schedule-wakeup-update.ts`).
const WAKEUP_CONTENT_FIELDS = new Set(["check", "maxRuns", "nextRunAt", "recurrence", "scenarioPrompt", "title"]);

export function changedScheduleFields(input: AgentScheduleUpdateInput): string[] {
  return Object.entries(input).flatMap(([key, value]) => value === undefined || ["operationKey", "requiredScope"].includes(key) ? [] : [key]);
}

export function isWakeupContentUpdate(input: AgentScheduleUpdateInput): boolean {
  const changed = changedScheduleFields(input);
  return changed.length > 0 && changed.every((key) => WAKEUP_CONTENT_FIELDS.has(key));
}

export function isPauseOnlyUpdate(input: AgentScheduleUpdateInput): boolean {
  return input.enabled === false && Object.entries(input).every(([key, value]) =>
    value === undefined || ["enabled", "operationKey", "requiredScope"].includes(key));
}

/**
 * The model-facing `maxRuns` field. A model once kept its own run counter in a workspace file; the
 * last sentence says the schedule already counts.
 */
export const agentScheduleMaxRunsField = agentScheduleMaxRunsSchema.describe(
  "The limit of successful runs in create/update, including silent ones without a message: \"10 раз\" means maxRuns:10. " +
    "Without the field the repeat is unlimited, null removes the limit. Pause, resume and run_now do not reset the limit; " +
    "once reached, the schedule ends by itself, there is no need to keep a run counter in a file.",
);

export const AGENT_SCHEDULE_PAUSE_NOTE =
  "Pause during a run returns pauseRequested:true: the current run finishes, the following ones are disabled.";
