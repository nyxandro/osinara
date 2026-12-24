/**
 * A wake-up whose run could not start goes on at its next time instead of stopping (#618).
 *
 * Export:
 * - `moveLeasedScheduleToNextRun`: releases a leased wake-up to its next time — the one its own run set, otherwise
 *   the rhythm's next one after now — and parks it only when it has no next time.
 *
 * Before #618 a turn that never started paused the wake-up and a failure before the hand-off ended it, so a long task
 * stopped until someone noticed. A missed run now costs one check: the next comes at its time, and what went wrong
 * stays in `last_error_code`, the audit trail and the log. A wake-up the person asked to pause, one that used up
 * its runs and a one-time one whose day came are parked as before.
 */
import type { PoolClient } from "pg";

import { nextAgentScheduleOccurrence } from "../agent-schedules/agent-schedule-next-occurrence.js";
import type { AgentScheduleRecurrenceKind } from "../agent-schedules/agent-schedule-record.js";

interface LeasedScheduleRow {
  completed_runs: number;
  family_id: string;
  max_runs: number | null;
  next_run_at: Date;
  occurrence_index: number;
  pause_requested: boolean;
  recurrence_kind: AgentScheduleRecurrenceKind;
  requested_next_run_at: Date | null;
}

/** Its run never started, so a time set apart is the day "run it now" stood in front of: it stays for the resumption. */
async function park(client: PoolClient, scheduleId: string, code: string | null): Promise<void> {
  await client.query(
    `UPDATE agent_schedules
        SET status = 'paused', pause_requested = false, lease_token = NULL, lease_expires_at = NULL,
            dispatch_started_at = NULL, attempts = 0, last_error_code = $2, updated_at = now()
      WHERE id = $1 AND status = 'leased'`,
    [scheduleId, code],
  );
}

export async function moveLeasedScheduleToNextRun(
  client: PoolClient,
  scheduleId: string,
  code: string,
  // `keepsOwnDay`: the run was started by the schedule's check, so its own day has not come yet (#638).
  // A routine move (the conversation waits to be replaced) is information, not a failure.
  options: { readonly keepsOwnDay: boolean; readonly routine: boolean },
): Promise<void> {
  const leased = await client.query<LeasedScheduleRow>(
    `SELECT family_id, recurrence_kind, requested_next_run_at, occurrence_index, max_runs, completed_runs, next_run_at,
            pause_requested
       FROM agent_schedules WHERE id = $1 AND status = 'leased'
      FOR UPDATE`,
    [scheduleId],
  );
  const row = leased.rows[0];
  if (!row) return;
  const now = new Date();
  // The person's pause is theirs, not a stop by itself.
  if (row.pause_requested) return await park(client, scheduleId, null);
  const runsUsed = row.max_runs !== null && row.completed_runs >= row.max_runs;
  const next = runsUsed
    ? null
    : row.requested_next_run_at !== null
      ? { next_index: row.occurrence_index, next_run_at: row.requested_next_run_at }
      : options.keepsOwnDay
        ? { next_index: row.occurrence_index, next_run_at: row.next_run_at }
        : await nextAgentScheduleOccurrence(client, scheduleId, row.recurrence_kind, now);
  if (next === null) return await park(client, scheduleId, code);
  await client.query(
    `UPDATE agent_schedules
        SET status = 'active', next_run_at = $2, occurrence_index = $3,
            lease_token = NULL, lease_expires_at = NULL, dispatch_started_at = NULL, attempts = 0,
            last_error_code = $4, pause_requested = false, requested_next_run_at = NULL, updated_at = now()
      WHERE id = $1`,
    [scheduleId, next.next_run_at, next.next_index, code],
  );
  await client.query(
    `INSERT INTO audit_events (family_id, event_type, subject_id, metadata)
     VALUES ($1, 'agent_schedule.conversation_skipped', $2, jsonb_build_object('code', $3::text))`,
    [row.family_id, scheduleId, code],
  );
  const line = JSON.stringify({
    causeCode: code,
    code: options.routine ? "AGENT_CONVERSATION_WAKEUP_WAITS_FOR_NEW_CONVERSATION" : "AGENT_CONVERSATION_WAKEUP_SKIPPED",
    nextRunAt: next.next_run_at.toISOString(),
    scheduleId,
  });
  if (options.routine) console.info(line);
  else console.error(line);
}
