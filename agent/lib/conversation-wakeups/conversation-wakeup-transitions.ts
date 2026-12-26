/**
 * Terminal transitions shared by every stage of a wake-up in its chat queue.
 *
 * Exports:
 * - `CONVERSATION_CHANGED_CODE`: the conversation is gone with no replacement it moved into; the wake-up is parked.
 * - `WAKEUP_NOT_STARTED_CODE`: the turn never started; the wake-up goes on at its next time (#618).
 * - `CONVERSATION_ROTATING_CODE`: the conversation waits to be replaced; the wake-up goes on at its next time.
 * - `WAKEUP_HANDOFF_FAILED_CODE`: a pause code kept for wake-ups that stopped this way before; nothing writes it now.
 * - `WAKEUP_LEASE_LOST_CODE`: the queue item is no longer owned by this processor.
 * - `inTransaction`: runs one wake-up transition atomically.
 * - `closeWakeup`: makes the queue item terminal and frees its chat's lane.
 * - `withdrawUnstartedRun`: removes a run whose turn never started; its schedule goes on at its next time when the
 *   turn missed its start, and is parked for any other reason.
 * - `parkLeasedSchedule`: releases a leased schedule as paused.
 * - `failUnstartedRun`: fails a run whose turn will never start. Its schedule fails with it only when nothing can run
 *   it any more (the author or the chat is gone, the item is stale, the conversation was erased); otherwise it goes
 *   on at its next time (`conversation-wakeup-next-run.ts`).
 *
 * Key constructs:
 * - The lane mark on the queue row is removed by every terminal transition here. A removed run
 *   takes its queue item with it, and deleting the item clears the mark by its foreign key.
 * - A withdrawn run frees its occurrence: resuming the schedule runs the same due time again.
 */
import type { PoolClient } from "pg";

import { SCHEDULE_RUN_WITHDRAWN_CODE, scheduleAuthorIsGone } from "../agent-schedules/agent-schedule-former-author.js";
import { RUN_OF_OWN_DAY } from "../agent-schedules/claimed-agent-schedule.js";
import { AppError } from "../app-error.js";
import { database } from "../database.js";
import { settleScheduleCheckRun } from "../schedule-checks/schedule-check-store.js";
import { moveLeasedScheduleToNextRun } from "./conversation-wakeup-next-run.js";

export const CONVERSATION_CHANGED_CODE = "AGENT_SCHEDULE_CONVERSATION_CHANGED";
/** The conversation waits to be replaced (#618): the wake-up goes on at its next time, in the new one. */
export const CONVERSATION_ROTATING_CODE = "AGENT_SCHEDULE_CONVERSATION_ROTATING";
export const WAKEUP_NOT_STARTED_CODE = "AGENT_CONVERSATION_WAKEUP_NOT_STARTED";
export const WAKEUP_HANDOFF_FAILED_CODE = "AGENT_CONVERSATION_WAKEUP_HANDOFF_FAILED";
// The item shares the chat's Telegram lane and its lease, so the ingress observer's code applies.
export const WAKEUP_LEASE_LOST_CODE = "AGENT_TELEGRAM_LEASE_LOST";

const DESTINATION_REVOKED_CODE = "AGENT_SCHEDULE_DESTINATION_REVOKED";
/** Causes after which nothing can run the wake-up any more: its chat is gone, its item is stale, or the
 * conversation it ran in was erased. Any other failure before the hand-off leaves it to its next time. */
const SCHEDULE_ENDING_CODES = new Set([
  DESTINATION_REVOKED_CODE,
  "AGENT_CONVERSATION_WAKEUP_STALE",
  "AGENT_CONVERSATION_WAKEUP_TURN_LOST",
]);

export function wakeupLeaseLost(): AppError {
  return new AppError(WAKEUP_LEASE_LOST_CODE, "Срок обработки пробуждения в очереди чата истёк");
}

export async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function closeWakeup(
  client: PoolClient,
  wakeupId: string,
  outcome: { status: "completed" } | { code: string; message: string; status: "failed" },
): Promise<void> {
  const failed = outcome.status === "failed";
  await client.query(
    `UPDATE telegram_ingress_wakeups
        SET status = $2, lease_token = NULL, lease_expires_at = NULL, last_error_code = $3,
            last_error_message = left($4, 1000), completed_at = now(), updated_at = now()
      WHERE id = $1`,
    [wakeupId, outcome.status, failed ? outcome.code : null, failed ? outcome.message : null],
  );
  await client.query("UPDATE telegram_ingress_queues SET active_wakeup_id = NULL WHERE active_wakeup_id = $1", [wakeupId]);
}

interface CheckRunRow { check_revision: number | null; check_trigger: string | null; own_day: boolean }

/** What a check had found for this run is met again at a later look (#638). Returns whether the own day is still to come. */
async function releaseCheck(client: PoolClient, scheduleId: string, run: CheckRunRow): Promise<boolean> {
  if (run.check_trigger === null) return false;
  await settleScheduleCheckRun(client, { now: new Date(), position: null, revision: run.check_revision, scheduleId, succeeded: false });
  return !run.own_day;
}

/**
 * Returns false when the turn was admitted meanwhile: that turn now owns the run. The admission
 * of a later turn needs this run, so a turn that was still on its way can no longer start.
 */
export async function withdrawUnstartedRun(
  client: PoolClient,
  scheduleId: string,
  runId: string,
  code: string | null,
): Promise<boolean> {
  const removed = (await client.query<CheckRunRow>(
    `DELETE FROM agent_schedule_runs AS run
      USING agent_schedules AS schedule
      WHERE run.id = $1 AND schedule.id = run.schedule_id AND run.recovery_protocol = 2
        AND run.status IN ('dispatching', 'running') AND run.agent_turn_id IS NULL
      RETURNING run.check_trigger, run.check_revision, ${RUN_OF_OWN_DAY} AS own_day`,
    [runId],
  )).rows[0];
  if (removed === undefined) return false;
  const keepsOwnDay = await releaseCheck(client, scheduleId, removed);
  if (code === WAKEUP_NOT_STARTED_CODE) await moveLeasedScheduleToNextRun(client, scheduleId, code, { keepsOwnDay, routine: false });
  else if (code === CONVERSATION_ROTATING_CODE) await moveLeasedScheduleToNextRun(client, scheduleId, code, { keepsOwnDay, routine: true });
  else await parkLeasedSchedule(client, scheduleId, code, { runNeverStarted: true });
  return true;
}

/**
 * Releases a leased schedule as paused; with a code, the agent sees it paused by itself. A time set apart is dropped with the
 * run that set it; before a run that never started, it is the day "run it now" stood in front of, and it stays.
 */
export async function parkLeasedSchedule(
  client: PoolClient, scheduleId: string, code: string | null, options: { readonly runNeverStarted: boolean } = { runNeverStarted: false },
): Promise<void> {
  await client.query(
    `UPDATE agent_schedules
        SET status = 'paused', pause_requested = false, lease_token = NULL, lease_expires_at = NULL,
            dispatch_started_at = NULL, attempts = 0, last_error_code = $2, updated_at = now(),
            requested_next_run_at = CASE WHEN $3::boolean THEN requested_next_run_at END
      WHERE id = $1 AND status = 'leased'`,
    [scheduleId, code, options.runNeverStarted],
  );
  if (code !== null) {
    await client.query(
      `INSERT INTO audit_events (family_id, event_type, subject_id, metadata)
       SELECT family_id, 'agent_schedule.conversation_paused', id, jsonb_build_object('code', $2::text)
         FROM agent_schedules WHERE id = $1`,
      [scheduleId, code],
    );
  }
}

export async function failUnstartedRun(client: PoolClient, scheduleId: string, runId: string, code: string): Promise<void> {
  // The owner took the author out of the family (#642): the wake-up waits paused, and that is no failure.
  const withdrawn = code === DESTINATION_REVOKED_CODE && await scheduleAuthorIsGone(client, scheduleId);
  const failed = (await client.query<CheckRunRow>(
    `UPDATE agent_schedule_runs AS run
        SET status = 'failed', error_code = $2, completed_at = now(), check_position = NULL, updated_at = now()
       FROM agent_schedules AS schedule
      WHERE run.id = $1 AND schedule.id = run.schedule_id AND run.status IN ('dispatching', 'running')
      RETURNING run.check_trigger, run.check_revision, ${RUN_OF_OWN_DAY} AS own_day`,
    [runId, withdrawn ? SCHEDULE_RUN_WITHDRAWN_CODE : code],
  )).rows[0];
  const keepsOwnDay = failed !== undefined && await releaseCheck(client, scheduleId, failed);
  if (withdrawn) {
    await parkLeasedSchedule(client, scheduleId, null);
    return;
  }
  const ending = SCHEDULE_ENDING_CODES.has(code);
  if (ending) {
    await client.query(
      `UPDATE agent_schedules
          SET status = 'failed', pause_requested = false, lease_token = NULL, lease_expires_at = NULL,
              dispatch_started_at = NULL, last_error_code = $2, updated_at = now(), requested_next_run_at = NULL
        WHERE id = $1 AND status = 'leased'`,
      [scheduleId, code],
    );
  } else {
    await moveLeasedScheduleToNextRun(client, scheduleId, code, { keepsOwnDay, routine: false });
  }
  await client.query(
    `INSERT INTO operational_incidents (operation_key, code, summary, context)
     VALUES ($1, 'AGENT_SCHEDULE_EXECUTION_FAILED',
             'Не удалось выполнить пробуждение в разговоре. Проверьте состояние сценария.',
             jsonb_build_object('scheduleId', $2::text, 'runId', $3::text, 'causeCode', $4::text))
     ON CONFLICT (operation_key) DO NOTHING`,
    // The owner gets each incident privately: a wake-up that goes on and fails the same way at every run (#618)
    // raises one incident for that cause a day, not one per run.
    [ending ? `schedule-run:${runId}` : `schedule-skip:${scheduleId}:${code}:${new Date().toISOString().slice(0, 10)}`,
      scheduleId, runId, code],
  );
}
