/**
 * A schedule leased for one run, as the code that starts the run needs it.
 *
 * Exports:
 * - `ClaimedAgentSchedule`: the leased schedule, its author and the run it is leased for.
 * - `ScheduleRunCheck`: what the schedule's check found, on a run a check started.
 * - `OwnDayRun`: on a run of the schedule's own day, when it is and whether another one is set already.
 * - `RUN_OF_OWN_DAY`: whether a run is the one of its schedule's own day, by the time it is for.
 * - `CLAIMABLE_SCHEDULE_COLUMNS`, `ClaimableScheduleRow`: the projection both claims read — a schedule whose own day
 *   came and one whose check found something. It needs `schedule`, `membership` and `users`.
 * - `claimedAgentSchedule`: a row with its lease and run.
 * - `leaseSchedule`: takes an active schedule for a run; null when somebody else has it.
 */
import type { PoolClient } from "pg";

import type { ScheduleCheckKind, ScheduleCheckTrigger } from "../schedule-checks/schedule-check-contract.js";
import type { IdleReview } from "../schedule-checks/idle-review.js";
import type { ScheduleWatch } from "../schedule-checks/schedule-watch.js";
import type { AgentScheduleRecurrenceKind, AgentScheduleScope } from "./agent-schedule-record.js";

export interface ScheduleRunCheck {
  readonly kind: ScheduleCheckKind;
  readonly output: string | null;
  readonly trigger: ScheduleCheckTrigger;
}

export interface OwnDayRun {
  readonly at: Date;
  /** The run was asked for now, and the day that had been set still comes after it: a run of the limit is left for it. */
  readonly laterDayKept: boolean;
}

export interface ClaimedAgentSchedule {
  completedRuns: number;
  executionContext: "conversation" | "isolated";
  /** Set on a run its check started; absent when the schedule's own day came. */
  found: ScheduleRunCheck | null;
  /** The schedule has brought the person nothing for long: this run decides what to do about it. */
  idleReview: IdleReview | null;
  maxRuns: number | null;
  authorUserId: string;
  capabilityAllowlist: string[];
  familyId: string;
  forumTopicId: string | null;
  groupId: string | null;
  historyWindowDays: number | null;
  id: string;
  leaseToken: string;
  messageThreadId: string | null;
  nextRunAt: string;
  /** The schedule's own day came, whether or not its check found something at that moment. */
  ownDay: OwnDayRun | null;
  recurrenceKind: AgentScheduleRecurrenceKind;
  role: "member" | "owner" | "recovery_owner";
  runId: string;
  scenarioPrompt: string;
  scope: AgentScheduleScope;
  telegramChatId: string;
  telegramChatType: "group" | "private" | "supergroup";
  telegramUserId: string;
  timezone: string;
  title: string;
  userRequest: string;
  /** What the server checks for this schedule, and how it has gone; absent without a check. */
  watch: ScheduleWatch | null;
}

export interface ClaimableScheduleRow {
  author_user_id: string;
  completed_runs: number;
  execution_context: "conversation" | "isolated";
  family_id: string;
  forum_topic_id: string | null;
  group_id: string | null;
  history_window_days: number | null;
  id: string;
  max_runs: number | null;
  message_thread_id: string | null;
  next_run_at: Date;
  recurrence_kind: AgentScheduleRecurrenceKind;
  requested_next_run_at: Date | null;
  role: "member" | "owner" | "recovery_owner";
  scenario_prompt: string;
  scope: AgentScheduleScope;
  telegram_chat_id: string;
  telegram_chat_type: "group" | "private" | "supergroup";
  telegram_user_id: string;
  timezone: string;
  title: string;
  tool_allowlist: string[];
  user_request: string;
}

/**
 * A run its check started before the own day is for the moment of the find; one of the own day, for that day. Needs `run` and
 * `schedule`. The schedule keeps microseconds, and a run's time passed through a JavaScript date.
 */
export const RUN_OF_OWN_DAY = "run.scheduled_for = date_trunc('milliseconds', schedule.next_run_at)";

export const CLAIMABLE_SCHEDULE_COLUMNS = `schedule.id::text, schedule.family_id::text, schedule.author_user_id::text,
  schedule.group_id::text, schedule.scope, schedule.title, schedule.user_request, schedule.scenario_prompt,
  schedule.timezone, schedule.recurrence_kind, schedule.next_run_at, schedule.requested_next_run_at, schedule.telegram_chat_id,
  schedule.telegram_chat_type, schedule.message_thread_id::text, schedule.forum_topic_id::text,
  schedule.history_window_days, schedule.tool_allowlist, membership.role, users.telegram_user_id,
  schedule.max_runs, schedule.completed_runs, schedule.execution_context`;

export function claimedAgentSchedule(
  row: ClaimableScheduleRow,
  run: Pick<ClaimedAgentSchedule, "found" | "idleReview" | "leaseToken" | "runId" | "watch"> & { readonly ownDay: boolean; readonly scheduledFor: Date },
): ClaimedAgentSchedule {
  return {
    authorUserId: row.author_user_id,
    capabilityAllowlist: row.tool_allowlist,
    completedRuns: row.completed_runs,
    executionContext: row.execution_context,
    familyId: row.family_id,
    forumTopicId: row.forum_topic_id,
    found: run.found,
    groupId: row.group_id,
    historyWindowDays: row.history_window_days,
    id: row.id,
    idleReview: run.idleReview,
    leaseToken: run.leaseToken,
    maxRuns: row.max_runs,
    messageThreadId: row.message_thread_id,
    nextRunAt: run.scheduledFor.toISOString(),
    ownDay: run.ownDay ? { at: run.scheduledFor, laterDayKept: row.requested_next_run_at !== null && (row.max_runs === null || row.completed_runs + 1 < row.max_runs) } : null,
    recurrenceKind: row.recurrence_kind,
    role: row.role,
    runId: run.runId,
    scenarioPrompt: row.scenario_prompt,
    scope: row.scope,
    telegramChatId: row.telegram_chat_id,
    telegramChatType: row.telegram_chat_type,
    telegramUserId: row.telegram_user_id,
    timezone: row.timezone,
    title: row.title,
    userRequest: row.user_request,
    watch: run.watch,
  };
}

/** `countsAttempt`: a start lost to a crash is repeated a few times for the same day; a check simply looks again. */
export async function leaseSchedule(
  client: PoolClient,
  scheduleId: string,
  lease: { readonly countsAttempt: boolean; readonly milliseconds: number; readonly now: Date },
): Promise<string | null> {
  const leased = await client.query<{ lease_token: string }>(
    `UPDATE agent_schedules
        SET status = 'leased', attempts = attempts + $4::integer, lease_token = gen_random_uuid(),
            lease_expires_at = $2::timestamptz + ($3::text || ' milliseconds')::interval,
            dispatch_started_at = NULL, updated_at = $2
      WHERE id = $1 AND status = 'active'
      RETURNING lease_token::text`,
    [scheduleId, lease.now, lease.milliseconds, lease.countsAttempt ? 1 : 0],
  );
  return leased.rows[0]?.lease_token ?? null;
}
