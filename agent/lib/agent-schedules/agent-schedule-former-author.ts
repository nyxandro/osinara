/**
 * Schedules of a person the owner took out of the family, or of a removed guest (#642).
 *
 * Exports:
 * - `SCHEDULE_RUN_WITHDRAWN_CODE`: the code of a run that ended with its author's access.
 * - `scheduleAuthorIsGone`: whether one schedule's author has lost access.
 * - `pauseFormerAuthorSchedules`: pauses every active schedule whose author has no access any more.
 * - `pauseFormerAuthorClaim`: the same for one claimed run that found its author gone; false when the author is still there.
 * - `adoptFormerAuthorSchedule`: a schedule its owner starts again becomes the owner's.
 *
 * Key constructs:
 * - A membership ends only by the owner's own decision, so an author without one is no failure: the schedule waits
 *   paused and the owner gets no alert about what they did themselves. A returning person resumes their own.
 * - A schedule's instructions are its author's, and they would run with the rights of whoever is named the author. So
 *   nothing moves to the owner by itself: only the owner's own «запусти», after they saw the schedule, does that.
 */
import type { PoolClient } from "pg";

import type { AgentScheduleAuthorization } from "./agent-schedule-context.js";
import type { MutableAgentScheduleRow } from "./agent-schedule-repository-helpers.js";

/** The run's code when it ended with its author's access: the monitoring view leaves such runs out of the failures. */
export const SCHEDULE_RUN_WITHDRAWN_CODE = "AGENT_SCHEDULE_ACCESS_REVOKED";

const AUTHOR_IS_GONE = `NOT EXISTS (
  SELECT 1 FROM family_memberships AS author WHERE author.family_id = schedule.family_id AND author.user_id = schedule.author_user_id
)`;

function logPaused(ids: readonly string[]): void {
  if (ids.length > 0) console.info(JSON.stringify({ code: "AGENT_SCHEDULES_OF_FORMER_AUTHOR_PAUSED", scheduleIds: ids }));
}

/** Whether the schedule's author has lost access; false for a schedule that is gone itself. */
export async function scheduleAuthorIsGone(client: Pick<PoolClient, "query">, scheduleId: string): Promise<boolean> {
  const found = await client.query(`SELECT 1 FROM agent_schedules AS schedule WHERE schedule.id = $1 AND ${AUTHOR_IS_GONE}`, [scheduleId]);
  return found.rowCount === 1;
}

export async function pauseFormerAuthorSchedules(client: Pick<PoolClient, "query">, now: Date): Promise<void> {
  const paused = await client.query<{ id: string }>(
    `UPDATE agent_schedules AS schedule
        SET status = 'paused', pause_requested = false, last_error_code = NULL, updated_at = $1
      WHERE schedule.status = 'active' AND schedule.scope <> 'group' AND ${AUTHOR_IS_GONE}
      RETURNING schedule.id::text`,
    [now],
  );
  logPaused(paused.rows.map((row) => row.id));
}

export async function pauseFormerAuthorClaim(
  client: Pick<PoolClient, "query">,
  job: { readonly id: string; readonly leaseToken: string; readonly runId: string },
): Promise<boolean> {
  const paused = await client.query(
    `UPDATE agent_schedules AS schedule
        SET status = 'paused', pause_requested = false, lease_token = NULL, lease_expires_at = NULL,
            dispatch_started_at = NULL, last_error_code = NULL, updated_at = now()
      WHERE schedule.id = $1 AND schedule.status = 'leased' AND schedule.lease_token = $2 AND schedule.scope <> 'group'
        AND ${AUTHOR_IS_GONE}`,
    [job.id, job.leaseToken],
  );
  if (paused.rowCount !== 1) return false;
  await client.query(
    `UPDATE agent_schedule_runs SET status = 'failed', error_code = $3, completed_at = now(), updated_at = now()
      WHERE id = $1 AND lease_token = $2`,
    [job.runId, job.leaseToken, SCHEDULE_RUN_WITHDRAWN_CODE],
  );
  await client.query("DELETE FROM agent_schedule_history_snapshots WHERE run_id = $1", [job.runId]);
  logPaused([job.id]);
  return true;
}

export async function adoptFormerAuthorSchedule(
  client: Pick<PoolClient, "query">, auth: AgentScheduleAuthorization, schedule: MutableAgentScheduleRow,
): Promise<void> {
  if (schedule.scope !== "family" || schedule.author_user_id === auth.userId) return;
  const adopted = await client.query(
    `UPDATE agent_schedules AS schedule SET author_user_id = $2, updated_at = now()
      WHERE schedule.id = $1 AND ${AUTHOR_IS_GONE}
        AND EXISTS (SELECT 1 FROM family_memberships WHERE family_id = schedule.family_id AND user_id = $2 AND role = 'owner')`,
    [schedule.id, auth.userId],
  );
  if (adopted.rowCount !== 1) return;
  await client.query(
    `INSERT INTO audit_events (family_id, actor_user_id, event_type, subject_id, metadata)
     VALUES ($1, $2, 'agent_schedule.adopted', $3, jsonb_build_object('formerAuthorUserId', $4::text))`,
    [auth.familyId, auth.userId, schedule.id, schedule.author_user_id],
  );
  // What follows in the same transaction reads the author from the row it already holds.
  schedule.author_user_id = auth.userId;
}
