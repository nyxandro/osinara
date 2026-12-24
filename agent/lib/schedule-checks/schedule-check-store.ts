/**
 * The stored check of a schedule and its transitions (#638).
 *
 * Exports:
 * - `replaceScheduleCheck`, `removeScheduleCheck`: the check as a person or the agent sets it.
 * - `saveScheduleCheckLook`: what a look leaves.
 * - `settleScheduleCheckRun`: what a run that a check started leaves when it ends.
 * - `discardStrandedCheckRuns`: runs of a check whose start a crash cut.
 *
 * Key constructs:
 * - A find counts as seen only when its run has ended with a result. A run that failed or never started leaves the position,
 *   and the check looks again later and later, up to an hour apart: at least once, never lost.
 * - A look or a run begun under an old condition never writes the position of a new one (`revision`).
 */
import type { PoolClient } from "pg";

import type { JsonObject } from "../../runtime/json.js";
import type { ScheduleCheckSpec } from "./schedule-check-contract.js";
import { retryDelayMinutes, type ScheduleCheckDecision } from "./schedule-check-decision.js";

const MINUTE = 60_000;

/**
 * Sets or replaces a schedule's check: what the old one remembered and stumbled over does not concern the new one. The same
 * condition at another pace goes on from where it was, or what came since the last look would be passed over.
 */
export async function replaceScheduleCheck(
  client: PoolClient,
  scheduleId: string,
  spec: ScheduleCheckSpec,
  firstLook: { readonly at: Date; readonly position: JsonObject | null },
): Promise<void> {
  const repaced = await client.query(
    `UPDATE agent_schedule_checks SET interval_minutes = $4, next_check_at = $5::timestamptz + make_interval(mins => $4), updated_at = now()
      WHERE schedule_id = $1 AND kind = $2 AND condition = $3`,
    [scheduleId, spec.kind, spec.condition, spec.everyMinutes, firstLook.at],
  );
  if (repaced.rowCount === 1) return;
  await client.query(
    `INSERT INTO agent_schedule_checks (schedule_id, kind, condition, interval_minutes, next_check_at, position, last_checked_at, set_at)
     VALUES ($1, $2, $3, $4, $5::timestamptz + make_interval(mins => $4), $6::jsonb, $5, $5)
     ON CONFLICT (schedule_id) DO UPDATE
       SET kind = EXCLUDED.kind, condition = EXCLUDED.condition, interval_minutes = EXCLUDED.interval_minutes,
           next_check_at = EXCLUDED.next_check_at, position = EXCLUDED.position, last_checked_at = EXCLUDED.last_checked_at,
           set_at = EXCLUDED.set_at,
           revision = EXCLUDED.revision, taken_at = NULL, looked_at = NULL, quiet_checks = 0, last_found_at = NULL, trouble = NULL,
           trouble_since = NULL, trouble_count = 0, trouble_told = false, last_error_code = NULL, retries = 0, updated_at = now()`,
    [scheduleId, spec.kind, spec.condition, spec.everyMinutes, firstLook.at, firstLook.position === null ? null : JSON.stringify(firstLook.position)],
  );
}

export async function removeScheduleCheck(client: PoolClient, scheduleId: string): Promise<void> {
  await client.query("DELETE FROM agent_schedule_checks WHERE schedule_id = $1", [scheduleId]);
}

/** What a look leaves on the check; one that did not happen leaves the time of the last one that did. */
export async function saveScheduleCheckLook(
  client: PoolClient, check: { readonly revision: number; readonly scheduleId: string; readonly takenAt: Date }, decision: ScheduleCheckDecision, now: Date,
): Promise<void> {
  const { trouble } = decision.state;
  await client.query(
    `UPDATE agent_schedule_checks
        SET position = $3::jsonb, quiet_checks = $4, trouble = $5, trouble_since = $6, trouble_count = $7, trouble_told = $8,
            last_error_code = $9, next_check_at = $10, last_checked_at = CASE WHEN $5::text IS NULL THEN $11 ELSE last_checked_at END,
            looked_at = $12, updated_at = $11
      WHERE schedule_id = $1 AND revision = $2`,
    [
      check.scheduleId, check.revision, decision.state.position === null ? null : JSON.stringify(decision.state.position),
      decision.state.quietChecks, trouble?.kind ?? null, trouble?.since ?? null, trouble?.count ?? 0, trouble?.told ?? false,
      trouble?.errorCode ?? null, decision.nextCheckAt, now, check.takenAt,
    ],
  );
}

/**
 * The end of a run its check started. With a result the find counts as seen; a run that came to nothing leaves it to be
 * found again, and a trouble nobody heard about is told again.
 */
export async function settleScheduleCheckRun(
  client: PoolClient,
  run: {
    readonly now: Date; readonly position: JsonObject | null; readonly revision: number | null; readonly scheduleId: string; readonly succeeded: boolean;
  },
): Promise<void> {
  const watched = (await client.query<{ interval_minutes: number; retries: number }>(
    "SELECT interval_minutes, retries FROM agent_schedule_checks WHERE schedule_id = $1 AND revision = $2 FOR UPDATE",
    [run.scheduleId, run.revision],
  )).rows[0];
  if (watched === undefined) return;
  const at = (minutes: number) => new Date(run.now.getTime() + minutes * MINUTE);
  if (run.succeeded) {
    await client.query(
      `UPDATE agent_schedule_checks
          SET position = coalesce($2::jsonb, position), retries = 0, next_check_at = $3, updated_at = $4,
              quiet_checks = CASE WHEN $2::jsonb IS NULL THEN quiet_checks ELSE 0 END,
              last_found_at = CASE WHEN $2::jsonb IS NULL THEN last_found_at ELSE $4 END
        WHERE schedule_id = $1`,
      [run.scheduleId, run.position === null ? null : JSON.stringify(run.position), at(watched.interval_minutes), run.now],
    );
    return;
  }
  await client.query(
    // The look behind this run is void: an own day that is still to come waits for another.
    `UPDATE agent_schedule_checks
        SET retries = retries + 1, trouble_told = false, next_check_at = $2, taken_at = NULL, looked_at = NULL, updated_at = $3
      WHERE schedule_id = $1`,
    [run.scheduleId, at(retryDelayMinutes(watched.interval_minutes, watched.retries + 1)), run.now],
  );
}

/** Runs of a check that a crash cut before they started, their schedule free again: the check finds the same anew. */
export async function discardStrandedCheckRuns(client: PoolClient, now: Date): Promise<void> {
  const stranded = await client.query<{ check_revision: number | null; schedule_id: string }>(
    `DELETE FROM agent_schedule_runs AS run
      USING agent_schedules AS schedule
      WHERE schedule.id = run.schedule_id AND run.check_trigger IS NOT NULL AND run.status = 'claimed'
        AND schedule.lease_token IS DISTINCT FROM run.lease_token
      RETURNING run.schedule_id::text, run.check_revision`,
  );
  for (const row of stranded.rows) {
    await settleScheduleCheckRun(client, { now, position: null, revision: row.check_revision, scheduleId: row.schedule_id, succeeded: false });
  }
}
