/**
 * SQL-backed completion helpers for scheduled agent runs.
 *
 * Exports:
 * - `AgentScheduleRunOutcome`: delivered result, a result kept for a resend, deliberate silence, a run cut because
 *   access was taken away, or failure with its code.
 * - `finishActiveAgentScheduleRun`: marks a running hand-off completed or failed and advances recurrence.
 * - `completeDeliveredAgentScheduleRun`: atomically records Telegram delivery and successful completion.
 *
 * Key constructs:
 * - A deliberately silent run advances `completed_runs` like a delivered one: `max_runs` limits
 *   executions, and a limited scenario that keeps finding nothing to report must still end.
 * - A monitor's next tick never lands after its window, and the run due at the window's end is its
 *   last: the watch is over once the agent reported how it went.
 * - The time a wake-up's own run set for its next check (#618) replaces the rhythm's, whatever the run's outcome;
 *   the rhythm then counts from that time, which the update already made its anchor.
 */
import type { PoolClient } from "pg";

import { AppError } from "../app-error.js";
import { recordOperationalIncident } from "../operational-incidents/owner-alerts.js";
import { SCHEDULE_RUN_WITHDRAWN_CODE } from "./agent-schedule-former-author.js";
import { scheduleFailureSummary } from "./agent-schedule-failure-summary.js";
import { nextAgentScheduleOccurrence } from "./agent-schedule-next-occurrence.js";
import { recordProactiveDelivery } from "../proactive-deliveries/proactive-delivery-repository.js";
import type { AgentScheduleExecutionContext, AgentScheduleRecurrenceKind } from "./agent-schedule-record.js";

interface ActiveRunRow {
  delivery_may_have_happened: boolean;
  occurrence_index: number;
  requested_next_run_at: Date | null;
  monitor_window_closed: boolean;
  completed_runs: number;
  max_runs: number | null;
  pause_requested: boolean;
  family_id: string;
  recurrence_kind: AgentScheduleRecurrenceKind;
  run_id: string;
  schedule_id: string;
  execution_context: AgentScheduleExecutionContext;
  owner_may_read_title: boolean;
  timezone: string;
  title: string;
  tool_called: boolean;
  update_waiting: boolean;
}

export type AgentScheduleRunOutcome =
  | { kind: "delivered" }
  // The answer's send broke in the network and its chat was offered to have it sent again (#589): the
  // run did its work, and the owner is not told.
  | { kind: "offered" }
  // The model finished the run with the empty-delivery marker, as its scenario allowed.
  | { kind: "silent" }
  // Its person or chat lost access while it ran (#642): nobody is alerted. A schedule whose author is gone is
  // paused by the removal itself or by the next minute's pass (`agent-schedule-former-author.ts`).
  | { kind: "withdrawn" }
  | { errorCode: string; kind: "failed" };

// Silence claimed after a delivery may already have started cannot be told apart from a lost receipt.
const SILENCE_AFTER_DELIVERY_CODE = "AGENT_SCHEDULE_DELIVERY_CONFIRMATION_MISSING";

export interface CompleteDeliveredAgentScheduleRunInput {
  applicationSessionId: string;
  content: string;
  deliveredAt: Date;
  agentSessionId: string;
  familyId: string;
  groupId: string | null;
  messageThreadId: string | null;
  ownerUserId: string | null;
  runId: string;
  scheduledFor: Date;
  scope: "family" | "group" | "personal";
  telegramChatId: string;
  telegramMessageId: string;
  title: string;
}

export async function finishActiveAgentScheduleRun(
  client: PoolClient,
  input: {
    applicationSessionId: string;
    completedAt: Date;
    agentSessionId: string;
    outcome: AgentScheduleRunOutcome;
    /** A conversation run shares its session with ordinary turns, so it is also selected by id. */
    runId?: string;
  },
): Promise<boolean> {
  const active = await client.query<ActiveRunRow>(
    `SELECT run.id AS run_id, schedule.id AS schedule_id, schedule.family_id,
            schedule.recurrence_kind, schedule.max_runs, schedule.completed_runs, schedule.pause_requested,
            schedule.occurrence_index, schedule.requested_next_run_at,
            coalesce(run.scheduled_for >= schedule.check_until, false) AS monitor_window_closed,
            schedule.title, schedule.timezone, schedule.execution_context,
            (schedule.scope <> 'personal' OR EXISTS (
              SELECT 1 FROM family_memberships owner WHERE owner.user_id = schedule.owner_user_id AND owner.role = 'owner'
            )) AS owner_may_read_title,
            EXISTS (SELECT 1 FROM agent_tool_calls call WHERE call.turn_id = run.agent_turn_id) AS tool_called,
            EXISTS (SELECT 1 FROM runtime_maintenance WHERE phase <> 'ready') AS update_waiting,
            EXISTS (
              SELECT 1 FROM telegram_final_deliveries delivery
              WHERE delivery.application_session_id = run.application_session_id
                AND delivery.agent_session_id = run.agent_session_id
                -- A conversation run shares its session with every ordinary turn: only its own turn counts.
                AND (delivery.agent_turn_id = run.agent_turn_id OR (run.agent_turn_id IS NULL AND run.recovery_protocol <> 2))
                AND (delivery.status IN ('started','ambiguous','delivered') OR EXISTS (
                  SELECT 1 FROM telegram_final_delivery_chunks chunk WHERE chunk.delivery_id = delivery.id
                ))
            ) AS delivery_may_have_happened
       FROM agent_schedule_runs AS run
       JOIN agent_schedules AS schedule ON schedule.id = run.schedule_id
      WHERE run.application_session_id = $1
        AND run.agent_session_id = $2
        AND run.status = 'running'
        AND schedule.status = 'leased'
        AND ($3::uuid IS NULL OR run.id = $3::uuid)
      FOR UPDATE OF run, schedule`,
    [input.applicationSessionId, input.agentSessionId, input.runId ?? null],
  );
  const row = active.rows[0];
  if (!row) return false;
  const outcome: AgentScheduleRunOutcome = input.outcome.kind === "silent" && row.delivery_may_have_happened
    ? { errorCode: SILENCE_AFTER_DELIVERY_CODE, kind: "failed" }
    : input.outcome;
  const withdrawn = outcome.kind === "withdrawn";
  const errorCode = outcome.kind === "failed" ? outcome.errorCode : withdrawn ? SCHEDULE_RUN_WITHDRAWN_CODE : null;
  const reportFailure = async (nextRunAt: Date | null): Promise<void> => {
    if (errorCode === null || withdrawn) return;
    await recordOperationalIncident({ key: `schedule-run:${row.run_id}`, code: "AGENT_SCHEDULE_EXECUTION_FAILED",
      summary: scheduleFailureSummary({
        answerMayHaveArrived: row.delivery_may_have_happened, errorCode, executionContext: row.execution_context, nextRunAt,
        paused: row.pause_requested, timezone: row.timezone, title: row.owner_may_read_title ? row.title : null,
        toolCalled: row.tool_called, updateWaiting: row.update_waiting,
      }),
      context: { runId: row.run_id, scheduleId: row.schedule_id, causeCode: errorCode } }, client);
  };

  // The run row is terminal before the schedule is re-opened, avoiding overlap windows.
  await client.query(
    `UPDATE agent_schedule_runs
        SET status = $2, completed_at = $3, error_code = $4, updated_at = $3
      WHERE id = $1`,
    [row.run_id, errorCode === null ? "completed" : "failed", input.completedAt, errorCode],
  );
  // History chunks exist only to serve the active model run and must not become retained copies.
  await client.query("DELETE FROM agent_schedule_history_snapshots WHERE run_id = $1", [row.run_id]);

  const completedRuns = row.completed_runs + (errorCode === null ? 1 : 0);
  const limitReached = row.max_runs !== null && completedRuns >= row.max_runs;
  // An unconfirmed run is never repeated — the run row above is terminal and the next occurrence is a new
  // one — but it no longer stops a recurring scenario for good (owner's decision 18.11.2026): a Telegram
  // 5xx or a lost connection once a month would otherwise leave an hourly scenario off until re-enabled.
  const requested = row.requested_next_run_at === null
    ? null : { next_index: row.occurrence_index, next_run_at: row.requested_next_run_at };
  const next = limitReached || row.monitor_window_closed
    ? null : requested ?? await nextAgentScheduleOccurrence(client, row.schedule_id, row.recurrence_kind, input.completedAt);
  if (!next) {
    // Cut by the owner's removal of its author, the schedule waits like the person's others; a group's own ends (#465).
    const waits = withdrawn && row.pause_requested;
    await client.query(
      `UPDATE agent_schedules
          SET status = $2, lease_token = NULL, lease_expires_at = NULL,
              dispatch_started_at = NULL, last_error_code = $3, updated_at = $4,
              completed_runs = $5, pause_requested = false, requested_next_run_at = NULL
        WHERE id = $1`,
      [
        row.schedule_id,
        waits ? "paused" : errorCode === null ? "completed" : "failed",
        waits ? null : errorCode,
        input.completedAt,
        completedRuns,
      ],
    );
    await reportFailure(null);
    return true;
  }

  const planned = await client.query<{ next_run_at: Date }>(
    `UPDATE agent_schedules
        SET status = $6, occurrence_index = $2, next_run_at = least($3::timestamptz, check_until),
            attempts = 0, lease_token = NULL, lease_expires_at = NULL,
            dispatch_started_at = NULL, last_error_code = $4, updated_at = $5,
            completed_runs = $7, pause_requested = false, requested_next_run_at = NULL
      WHERE id = $1
      RETURNING next_run_at`,
    [row.schedule_id, next.next_index, next.next_run_at, withdrawn ? null : errorCode, input.completedAt,
      row.pause_requested ? "paused" : "active", completedRuns],
  );
  await reportFailure(planned.rows[0]!.next_run_at);
  return true;
}

export async function completeDeliveredAgentScheduleRun(
  client: PoolClient,
  input: CompleteDeliveredAgentScheduleRunInput,
): Promise<"completed" | "duplicate" | "state_conflict"> {
  // The trusted run id anchors the receipt even if later lifecycle validation finds corruption.
  const run = await client.query<{ identity_matches: boolean; status: string }>(
    `SELECT status::text,
            application_session_id = $2::uuid AND agent_session_id = $3 AS identity_matches
       FROM agent_schedule_runs
      WHERE id = $1`,
    [input.runId, input.applicationSessionId, input.agentSessionId],
  );
  const durableRun = run.rows[0];
  if (!durableRun) {
    throw new AppError(
      "AGENT_SCHEDULE_DELIVERY_STATE_INVALID",
      "Доставленный результат расписания не связан с активным запуском",
    );
  }

  // Telegram has already accepted the message, so its exact receipt must survive any state conflict.
  await recordProactiveDelivery(client, {
    content: input.content,
    deliveredAt: input.deliveredAt,
    familyId: input.familyId,
    groupId: input.groupId,
    messageThreadId: input.messageThreadId,
    ownerUserId: input.ownerUserId,
    scheduledFor: input.scheduledFor,
    scope: input.scope,
    sourceId: input.runId,
    sourceKind: "agent_schedule",
    telegramChatId: input.telegramChatId,
    telegramMessageId: input.telegramMessageId,
    title: input.title,
  });
  if (!durableRun.identity_matches || durableRun.status !== "running") {
    return durableRun.identity_matches && durableRun.status === "completed"
      ? "duplicate"
      : "state_conflict";
  }

  // Normal state completion and the already-written receipt commit in the same transaction.
  const completed = await finishActiveAgentScheduleRun(client, {
    applicationSessionId: input.applicationSessionId,
    completedAt: input.deliveredAt,
    agentSessionId: input.agentSessionId,
    outcome: { kind: "delivered" },
  });
  if (completed) return "completed";

  // A concurrent replay of the turn's end may finish after the initial state read; accept its exact receipt.
  const existing = await client.query(
    `SELECT 1
       FROM agent_schedule_runs run
       JOIN proactive_deliveries delivery
         ON delivery.source_kind = 'agent_schedule' AND delivery.source_id = run.id
      WHERE run.id = $1 AND run.application_session_id = $2 AND run.agent_session_id = $3
        AND run.status = 'completed' AND delivery.telegram_message_id = $4::bigint`,
    [input.runId, input.applicationSessionId, input.agentSessionId, input.telegramMessageId],
  );
  return existing.rowCount === 1 ? "duplicate" : "state_conflict";
}
