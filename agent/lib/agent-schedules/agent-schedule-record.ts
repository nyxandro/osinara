/**
 * Agent schedule domain records and stable operation hashing.
 *
 * Exports:
 * - Schedule recurrence, row, and user-facing record types.
 * - `rowToRecurrence`: the recurrence a row holds.
 * - `rowToAgentSchedule`: converts PostgreSQL rows to tool-safe records.
 * - `agentScheduleOperationHash`: replay protection digest for mutation tools.
 */
import { createHash } from "node:crypto";

import { scheduleTiming } from "./agent-schedule-timing.js";

export type AgentScheduleScope = "family" | "group" | "personal";
/** `conversation`: a turn in the chat's own session; `isolated`: a separate empty session. */
export type AgentScheduleExecutionContext = "conversation" | "isolated";
export type AgentScheduleStatus = "active" | "completed" | "failed" | "leased" | "paused";
export const AGENT_SCHEDULE_SIMPLE_RECURRENCE_KINDS = ["daily", "minutely", "hourly", "monthly", "yearly"] as const;
export type AgentScheduleSimpleRecurrenceKind = (typeof AGENT_SCHEDULE_SIMPLE_RECURRENCE_KINDS)[number];
export type AgentScheduleRecurrenceKind = AgentScheduleSimpleRecurrenceKind | "once" | "weekly";

export type AgentScheduleRecurrence =
  | { kind: "once" }
  | { interval: number; kind: AgentScheduleSimpleRecurrenceKind }
  | { daysOfWeek: number[]; interval: number; kind: "weekly" };

export interface AgentScheduleRow {
  check_command: string | null;
  check_failures: number;
  check_until: Date | null;
  completed_runs: number;
  execution_context: AgentScheduleExecutionContext;
  max_runs: number | null;
  pause_requested: boolean;
  created_at: Date;
  history_window_days: number | null;
  id: string;
  forum_topic_id: string | null;
  last_check_error_code: string | null;
  last_checked_at: Date | null;
  last_error_code: string | null;
  message_thread_id: string | null;
  next_run_at: Date;
  recurrence_days_of_week: number[] | null;
  recurrence_interval: number;
  recurrence_kind: AgentScheduleRecurrenceKind;
  /** The next check a running wake-up has set for itself (#618); its completion takes it. */
  requested_next_run_at: Date | null;
  /** The moment the rhythm counts from in the schedule's timezone, `YYYY-MM-DD HH:MM`. */
  rhythm_anchor_local: string;
  scenario_prompt: string;
  scope: AgentScheduleScope;
  skipped_at: Date | null;
  skipped_until: Date | null;
  status: AgentScheduleStatus;
  timezone: string;
  title: string;
  tool_allowlist: string[];
  updated_at: Date;
  user_request: string;
}

/** A monitor's check as the agent sees it in the list: the script, the window, and how it fares. */
export interface AgentScheduleCheckRecord {
  command: string;
  consecutiveFailures: number;
  lastCheckedAt: string | null;
  lastErrorCode: string | null;
  until: string;
}

export interface AgentScheduleRecord {
  /** Present only on a monitor, so plain schedules list exactly as before. */
  check?: AgentScheduleCheckRecord;
  completedRuns: number;
  executionContext: AgentScheduleExecutionContext;
  maxRuns: number | null;
  pauseRequested: boolean;
  createdAt: string;
  id: string;
  lastErrorCode: string | null;
  messageThreadId: string | null;
  /** The next run, in UTC and in the schedule's clock; absent while a run is going that has set no time of its own. */
  nextRunAt?: string;
  nextRunAtLocal?: string;
  recurrence: AgentScheduleRecurrence;
  /** The rhythm in words, in the schedule's clock; absent for a one-time schedule. */
  repeats?: string;
  scenarioPrompt: string;
  scope: AgentScheduleScope;
  /** Present only after its "read" button was pressed: runs before `until` pass without running. */
  skip?: AgentScheduleSkipRecord;
  status: AgentScheduleStatus;
  timezone: string;
  title: string;
  updatedAt: string;
  userRequest: string;
}

/** The last press of a button that read the scenario for the day (#480). */
export interface AgentScheduleSkipRecord {
  pressedAt: string;
  until: string;
}

export function rowToRecurrence(
  row: Pick<AgentScheduleRow, "recurrence_days_of_week" | "recurrence_interval" | "recurrence_kind">,
): AgentScheduleRecurrence {
  if (row.recurrence_kind === "once") return { kind: "once" };
  if (row.recurrence_kind !== "weekly") {
    return { interval: row.recurrence_interval, kind: row.recurrence_kind };
  }
  return {
    daysOfWeek: [...(row.recurrence_days_of_week ?? [])],
    interval: row.recurrence_interval,
    kind: "weekly",
  };
}

function rowCheck(row: AgentScheduleRow): AgentScheduleCheckRecord | null {
  if (row.check_command === null || row.check_until === null) return null;
  return {
    command: row.check_command,
    consecutiveFailures: row.check_failures,
    lastCheckedAt: row.last_checked_at?.toISOString() ?? null,
    lastErrorCode: row.last_check_error_code,
    until: row.check_until.toISOString(),
  };
}

export function rowToAgentSchedule(row: AgentScheduleRow): AgentScheduleRecord {
  const check = rowCheck(row);
  const recurrence = rowToRecurrence(row);
  const { nextRunAt, ...timing } = scheduleTiming({
    nextRunAt: row.next_run_at,
    recurrence,
    requestedNextRunAt: row.requested_next_run_at,
    rhythmAnchorLocal: row.rhythm_anchor_local,
    status: row.status,
    timezone: row.timezone,
  });
  const skip = row.skipped_until === null || row.skipped_at === null
    ? null
    : { pressedAt: row.skipped_at.toISOString(), until: row.skipped_until.toISOString() };
  return {
    ...(check === null ? {} : { check }),
    completedRuns: row.completed_runs,
    executionContext: row.execution_context,
    maxRuns: row.max_runs,
    pauseRequested: row.pause_requested,
    createdAt: row.created_at.toISOString(),
    id: row.id,
    lastErrorCode: row.last_error_code,
    messageThreadId: row.message_thread_id,
    ...(nextRunAt === undefined ? {} : { nextRunAt: nextRunAt.toISOString() }),
    ...timing,
    recurrence,
    scenarioPrompt: row.scenario_prompt,
    scope: row.scope,
    ...(skip === null ? {} : { skip }),
    status: row.status,
    timezone: row.timezone,
    title: row.title,
    updatedAt: row.updated_at.toISOString(),
    userRequest: row.user_request,
  };
}

export function agentScheduleOperationHash(input: unknown): string {
  // Stable JSON is enough here because tool inputs are parsed objects with deterministic key order.
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}
