/**
 * Durable agent schedule dispatch queue boundary.
 *
 * Exports:
 * - `agentScheduleDispatchRepository`: claim of schedules whose own day came, side-effect markers, run completion,
 *   silence, withdrawal and failure. A run a check starts is leased by `schedule-checks/schedule-check-repository.ts`.
 */
import type { PoolClient } from "pg";

import { AppError } from "../app-error.js";
import { recoverOrphanedConversationRuns } from "../conversation-wakeups/conversation-wakeup-orphans.js";
import { database } from "../database.js";
import { recoverUnstartedAgentSchedules } from "./agent-schedule-recovery.js";
import { recordOperationalIncident } from "../operational-incidents/owner-alerts.js";
import {
  AGENT_SCHEDULE_DISPATCH_MAX_SAFE_ATTEMPTS,
} from "./agent-schedule-config.js";
import {
  CLAIMABLE_SCHEDULE_COLUMNS, type ClaimableScheduleRow, claimedAgentSchedule, type ClaimedAgentSchedule, leaseSchedule, RUN_OF_OWN_DAY,
} from "./claimed-agent-schedule.js";
import { idleReviewDue } from "../schedule-checks/idle-review.js";
import { SCHEDULE_CHECK_OWN_DAY_WAIT_MINUTES } from "../schedule-checks/schedule-check-contract.js";
import { discardStrandedCheckRuns, settleScheduleCheckRun } from "../schedule-checks/schedule-check-store.js";
import { SILENCE_COLUMNS, type SilenceRow, silenceOf } from "../schedule-checks/schedule-silence-row.js";
import { SCHEDULE_CHECK_JSON, scheduleWatch, type StoredScheduleCheck } from "../schedule-checks/schedule-watch.js";
import { passDisconnectedGroupSchedules } from "./agent-schedule-disconnected-group.js";
import { pauseFormerAuthorClaim, pauseFormerAuthorSchedules } from "./agent-schedule-former-author.js";
import { passSkippedAgentSchedules } from "./agent-schedule-skip.js";
import {
  completeDeliveredAgentScheduleRun,
  type CompleteDeliveredAgentScheduleRunInput,
} from "./agent-schedule-run-completion.js";
import {
  authorizeAgentScheduleDelivery,
  type AgentScheduleDeliveryAuthorizationInput,
} from "./agent-schedule-delivery-authorization.js";
import {
  failAgentScheduleRun,
  failAgentScheduleRunByIdentityForNotification,
  failAgentScheduleRunForNotification,
} from "./agent-schedule-run-failure.js";
import { completeOfferedAgentScheduleRun } from "./agent-schedule-run-offered.js";
import { completeSilentAgentScheduleRun, withdrawAgentScheduleRun } from "./agent-schedule-run-silence.js";
import {
  beginAgentScheduleDispatch,
  markAgentScheduleRunning,
} from "./agent-schedule-dispatch-state.js";

interface ClaimOptions {
  leaseMilliseconds: number;
  limit: number;
  now: Date;
}

function requireClaimOptions(options: ClaimOptions): void {
  if (
    !(options.now instanceof Date) ||
    Number.isNaN(options.now.getTime()) ||
    !Number.isInteger(options.limit) ||
    options.limit < 1 ||
    !Number.isInteger(options.leaseMilliseconds) ||
    options.leaseMilliseconds < 1
  ) {
    throw new AppError(
      "AGENT_SCHEDULE_CLAIM_INVALID",
      "Диспетчер получил некорректные параметры агентных расписаний",
    );
  }
}

async function recordFailures(
  client: PoolClient,
  rows: readonly { family_id: string; id: string }[],
  errorCode: string,
): Promise<void> {
  for (const row of rows) {
    const run = (await client.query<{ id: string }>("SELECT id FROM agent_schedule_runs WHERE schedule_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1", [row.id])).rows[0];
    await recordOperationalIncident({ key: run ? `schedule-run:${run.id}` : `schedule:${row.id}:${errorCode}`,
      code: "AGENT_SCHEDULE_EXECUTION_FAILED", summary: "Не удалось выполнить агентное расписание. Проверьте состояние запуска.",
      context: { scheduleId: row.id, runId: run?.id ?? null, causeCode: errorCode } }, client);
    await client.query(
      `INSERT INTO audit_events (family_id, event_type, subject_id, metadata)
       VALUES ($1, 'agent_schedule.failed', $2, jsonb_build_object('code', $3::text))`,
      [row.family_id, row.id, errorCode],
    );
  }
}

/**
 * A separate scenario whose check found something and whose start then failed goes on: the find is met again later, as for a
 * wake-up. A run of the own day ends as any other. Returns false when this claim is not such a run.
 */
async function releaseCheckRunClaim(
  client: PoolClient, job: Pick<ClaimedAgentSchedule, "id" | "leaseToken" | "runId">, errorCode: string,
): Promise<boolean> {
  const failed = (await client.query<{ check_revision: number | null }>(
    `UPDATE agent_schedule_runs AS run
        SET status = 'failed', error_code = $4, completed_at = now(), updated_at = now(), check_position = NULL
       FROM agent_schedules AS schedule
      WHERE run.id = $1 AND schedule.id = $2 AND run.schedule_id = schedule.id AND run.lease_token = $3
        AND schedule.status = 'leased' AND schedule.lease_token = $3 AND run.check_trigger IS NOT NULL AND NOT (${RUN_OF_OWN_DAY})
      RETURNING run.check_revision`,
    [job.runId, job.id, job.leaseToken, errorCode],
  )).rows[0];
  if (failed === undefined) return false;
  await client.query(
    `UPDATE agent_schedules
        SET status = CASE WHEN pause_requested THEN 'paused'::agent_schedule_status ELSE 'active'::agent_schedule_status END,
            pause_requested = false, lease_token = NULL, lease_expires_at = NULL, dispatch_started_at = NULL,
            last_error_code = $2, updated_at = now()
      WHERE id = $1`,
    [job.id, errorCode],
  );
  await settleScheduleCheckRun(client, { now: new Date(), position: null, revision: failed.check_revision, scheduleId: job.id, succeeded: false });
  // One incident a day for a start that fails the same way at every find.
  await recordOperationalIncident({
    key: `schedule-skip:${job.id}:${errorCode}:${new Date().toISOString().slice(0, 10)}`, code: "AGENT_SCHEDULE_EXECUTION_FAILED",
    summary: "Не удалось запустить сценарий по найденному событию. Сервер повторит попытку сам.",
    context: { causeCode: errorCode, runId: job.runId, scheduleId: job.id },
  }, client);
  return true;
}

/** Recovers expired claims, then leases the schedules whose own day came. */
async function claimDueSchedules(options: ClaimOptions): Promise<ClaimedAgentSchedule[]> {
  requireClaimOptions(options);
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    await recoverUnstartedAgentSchedules(client, options.now);
    await recoverOrphanedConversationRuns(client, options.now);
    // A disconnected group's due occurrences pass before anything is claimed: they never run (#465).
    await passDisconnectedGroupSchedules(client, options.now);
    // A scenario read for the day by its button passes the rest of that day without running (#480).
    await passSkippedAgentSchedules(client, options.now);

    // Only an unfinished hand-off to the runtime expires; a confirmed running turn owns its lifecycle.
    const ambiguous = await client.query<{ family_id: string; id: string; lease_token: string }>(
      `WITH expired AS (
         SELECT schedule.id, schedule.family_id, schedule.lease_token::text AS lease_token
           FROM agent_schedules AS schedule
          WHERE schedule.status = 'leased' AND schedule.lease_expires_at < $1
            AND schedule.dispatch_started_at IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM agent_schedule_runs AS run
               WHERE run.schedule_id = schedule.id
                 AND run.lease_token = schedule.lease_token
                  AND run.status = 'dispatching'
                  AND run.recovery_protocol=0
            )
          FOR UPDATE
       ), updated AS (
         UPDATE agent_schedules AS schedule
            SET status = 'failed', pause_requested = false, lease_token = NULL, lease_expires_at = NULL,
                dispatch_started_at = NULL,
                last_error_code = 'AGENT_SCHEDULE_DELIVERY_AMBIGUOUS', updated_at = $1
           FROM expired
          WHERE schedule.id = expired.id
          RETURNING schedule.id, expired.family_id, expired.lease_token
       )
       SELECT id, family_id, lease_token FROM updated`,
      [options.now],
    );
    for (const row of ambiguous.rows) {
      await client.query(
        `UPDATE agent_schedule_runs
            SET status = 'ambiguous', error_code = 'AGENT_SCHEDULE_DELIVERY_AMBIGUOUS', updated_at = $3
          WHERE schedule_id = $1 AND lease_token = $2 AND status IN ('claimed', 'dispatching')`,
        [row.id, row.lease_token, options.now],
      );
      await client.query(
        `DELETE FROM agent_schedule_history_snapshots AS snapshot
          USING agent_schedule_runs AS run
          WHERE snapshot.run_id = run.id AND run.schedule_id = $1
            AND run.lease_token = $2 AND run.status = 'ambiguous'`,
        [row.id, row.lease_token],
      );
    }
    await recordFailures(client, ambiguous.rows, "AGENT_SCHEDULE_DELIVERY_AMBIGUOUS");

    // Crashes before handoff are safe to recover, but only for bounded attempts.
    const exhausted = await client.query<{ family_id: string; id: string }>(
      `UPDATE agent_schedules
          SET status = 'failed', pause_requested = false, lease_token = NULL, lease_expires_at = NULL,
              last_error_code = 'AGENT_SCHEDULE_ATTEMPTS_EXHAUSTED', updated_at = $1
        WHERE status = 'leased' AND lease_expires_at < $1 AND dispatch_started_at IS NULL
          AND attempts >= $2
        RETURNING id, family_id`,
      [options.now, AGENT_SCHEDULE_DISPATCH_MAX_SAFE_ATTEMPTS],
    );
    for (const row of exhausted.rows) {
      const terminalRuns = await client.query<{ id: string }>(
        `UPDATE agent_schedule_runs
            SET status = 'failed', error_code = 'AGENT_SCHEDULE_ATTEMPTS_EXHAUSTED',
                completed_at = $2, updated_at = $2
           WHERE schedule_id = $1 AND status = 'claimed' AND dispatch_started_at IS NULL`,
        [row.id, options.now],
      );
      if (terminalRuns.rowCount) {
        await client.query(
          `DELETE FROM agent_schedule_history_snapshots AS snapshot
            USING agent_schedule_runs AS run
            WHERE snapshot.run_id = run.id AND run.schedule_id = $1
              AND run.status = 'failed'`,
          [row.id],
        );
      }
    }
    await recordFailures(client, exhausted.rows, "AGENT_SCHEDULE_ATTEMPTS_EXHAUSTED");
    await client.query(
      `UPDATE agent_schedules
          SET status = CASE WHEN pause_requested THEN 'paused'::agent_schedule_status ELSE 'active'::agent_schedule_status END,
              pause_requested = false, lease_token = NULL, lease_expires_at = NULL, updated_at = $1
        WHERE status = 'leased' AND lease_expires_at < $1 AND dispatch_started_at IS NULL
          AND attempts < $2`,
      [options.now, AGENT_SCHEDULE_DISPATCH_MAX_SAFE_ATTEMPTS],
    );

    // A run a check had started and a crash cut before it began: the check finds the same again (#638).
    await discardStrandedCheckRuns(client, options.now);

    // A person the owner took out of the family: their schedules wait paused, and that is no failure (#642).
    await pauseFormerAuthorSchedules(client, options.now);

    // Changed trust zones invalidate proactive runs fail-closed.
    const invalid = await client.query<{ family_id: string; id: string }>(
      `UPDATE agent_schedules AS schedule
          SET status = 'failed', pause_requested = false, last_error_code = 'AGENT_SCHEDULE_DESTINATION_REVOKED',
              updated_at = $1
        WHERE schedule.status = 'active' AND (
           NOT EXISTS (
             SELECT 1 FROM family_memberships
              WHERE family_id = schedule.family_id AND user_id = schedule.author_user_id
            ) OR (
              schedule.scope = 'family' AND NOT EXISTS (
               SELECT 1 FROM telegram_groups AS group_row
                WHERE group_row.id = schedule.group_id
                  AND group_row.family_id = schedule.family_id
                  AND group_row.telegram_chat_id = schedule.telegram_chat_id
                  AND group_row.type = 'family_private'
              )
            ) OR (
              schedule.scope = 'group' AND (
                NOT EXISTS (
                  SELECT 1 FROM family_memberships AS owner_membership
                   WHERE owner_membership.family_id = schedule.family_id
                     AND owner_membership.user_id = schedule.author_user_id
                     AND owner_membership.role = 'owner'
                ) OR NOT EXISTS (
                  SELECT 1 FROM telegram_groups AS group_row
                   WHERE group_row.id = schedule.group_id
                     AND group_row.family_id = schedule.family_id
                     AND group_row.telegram_chat_id = schedule.telegram_chat_id
                     AND group_row.telegram_chat_type = schedule.telegram_chat_type
                     AND group_row.type = 'external'
                )
              )
            )
         )
        RETURNING schedule.id, schedule.family_id`,
      [options.now],
    );
    for (const row of invalid.rows) {
      await client.query(
        `UPDATE agent_schedule_runs
            SET status = 'failed', error_code = 'AGENT_SCHEDULE_DESTINATION_REVOKED',
                completed_at = $2, updated_at = $2
          WHERE schedule_id = $1 AND status = 'claimed' AND dispatch_started_at IS NULL`,
        [row.id, options.now],
      );
      await client.query(
        `DELETE FROM agent_schedule_history_snapshots AS snapshot
          USING agent_schedule_runs AS run
          WHERE snapshot.run_id = run.id AND run.schedule_id = $1
            AND run.status = 'failed'`,
        [row.id],
      );
    }
    await recordFailures(client, invalid.rows, "AGENT_SCHEDULE_DESTINATION_REVOKED");

    const candidates = await client.query<ClaimableScheduleRow & SilenceRow & { watch: StoredScheduleCheck | null }>(
      `SELECT ${CLAIMABLE_SCHEDULE_COLUMNS}, ${SILENCE_COLUMNS("schedule")}, ${SCHEDULE_CHECK_JSON("schedule")} AS watch
         FROM agent_schedules AS schedule
         JOIN family_memberships AS membership
           ON membership.family_id = schedule.family_id AND membership.user_id = schedule.author_user_id
         JOIN users ON users.id = schedule.author_user_id
         LEFT JOIN agent_schedule_checks AS watched ON watched.schedule_id = schedule.id
         WHERE schedule.status = 'active' AND schedule.next_run_at <= $1
           -- The server looks once more before the own day of a schedule it checks for (#638); a look that cannot finish holds
           -- that day only for some minutes. They count from the look: the day itself may be long past, after a pause or a
           -- stop of the application, and would then come without one.
           AND (watched.schedule_id IS NULL OR watched.looked_at >= schedule.next_run_at
             OR (watched.taken_at >= schedule.next_run_at AND watched.taken_at <= $1::timestamptz - make_interval(mins => $4)))
           AND NOT schedule.pause_requested
           -- A skip that landed after the pass above, or a lease that expired back to active, still holds (#480).
           AND (schedule.skipped_until IS NULL OR schedule.next_run_at >= schedule.skipped_until)
           AND (schedule.max_runs IS NULL OR schedule.completed_runs < schedule.max_runs)
          AND schedule.attempts < $3
        ORDER BY schedule.next_run_at, schedule.id
        FOR UPDATE OF schedule SKIP LOCKED
        LIMIT $2`,
      [options.now, options.limit, AGENT_SCHEDULE_DISPATCH_MAX_SAFE_ATTEMPTS, SCHEDULE_CHECK_OWN_DAY_WAIT_MINUTES],
    );

    const claimed: ClaimedAgentSchedule[] = [];
    for (const candidate of candidates.rows) {
      const leaseToken = await leaseSchedule(client, candidate.id, { countsAttempt: true, milliseconds: options.leaseMilliseconds, now: options.now });
      if (leaseToken === null) continue;
      // An external group's scenario is never asked in the group: its owner hears about it privately (#638).
      const idleReview = candidate.scope === "group"
        ? null : idleReviewDue(silenceOf(candidate), { foundByCheck: false, hasCheck: candidate.watch !== null, timezone: candidate.timezone }, options.now);
      // The same scheduled occurrence may be reclaimed only before the hand-off starts.
      const run = await client.query<{ id: string }>(
        `INSERT INTO agent_schedule_runs
           (schedule_id, family_id, scheduled_for, status, lease_token, updated_at, idle_review, person_must_hear)
         VALUES ($1, $2, $3, 'claimed', $4, $5, $6, $7)
         ON CONFLICT (schedule_id, scheduled_for) DO UPDATE
           SET status = 'claimed', lease_token = EXCLUDED.lease_token,
               dispatch_started_at = NULL, completed_at = NULL, error_code = NULL,
               updated_at = EXCLUDED.updated_at, idle_review = EXCLUDED.idle_review, person_must_hear = EXCLUDED.person_must_hear
         WHERE agent_schedule_runs.status = 'claimed'
           AND agent_schedule_runs.dispatch_started_at IS NULL
         RETURNING id`,
        [candidate.id, candidate.family_id, candidate.next_run_at, leaseToken, options.now, idleReview !== null, idleReview?.mustTellPerson ?? false],
      );
      const runId = run.rows[0]?.id;
      if (!runId) {
        // A terminal run for this occurrence means retrying would duplicate side effects.
        const failed = await client.query<{ family_id: string }>(
          `UPDATE agent_schedules
              SET status = 'failed', pause_requested = false, lease_token = NULL, lease_expires_at = NULL,
                  dispatch_started_at = NULL, last_error_code = 'AGENT_SCHEDULE_RUN_CONFLICT',
                  updated_at = $2
            WHERE id = $1 AND status = 'leased' AND lease_token = $3
            RETURNING family_id`,
          [candidate.id, options.now, leaseToken],
        );
        await recordFailures(
          client,
          failed.rows.map((row) => ({ family_id: row.family_id, id: candidate.id })),
          "AGENT_SCHEDULE_RUN_CONFLICT",
        );
        continue;
      }
      claimed.push(claimedAgentSchedule(candidate, {
        found: null, idleReview, leaseToken, ownDay: true, runId, scheduledFor: candidate.next_run_at, watch: scheduleWatch(candidate.watch),
      }));
    }

    await client.query("COMMIT");
    return claimed;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export const agentScheduleDispatchRepository = {
  claimDue: claimDueSchedules,

  markDispatchStarted: beginAgentScheduleDispatch,
  markRunning: markAgentScheduleRunning,

  async authorizeDelivery(input: AgentScheduleDeliveryAuthorizationInput): Promise<void> {
    await authorizeAgentScheduleDelivery(input);
  },

  async completeDeliveredRun(input: CompleteDeliveredAgentScheduleRunInput): Promise<boolean> {
    const client = await database().connect();
    let result: Awaited<ReturnType<typeof completeDeliveredAgentScheduleRun>>;
    try {
      await client.query("BEGIN");
      result = await completeDeliveredAgentScheduleRun(client, input);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    if (result === "state_conflict") {
      throw new AppError(
        "AGENT_SCHEDULE_DELIVERY_STATE_INVALID",
        "Доставленный результат расписания сохранён, но состояние запуска повреждено",
      );
    }
    return result === "completed";
  },

  async failClaim(job: Pick<ClaimedAgentSchedule, "id" | "leaseToken" | "runId">, errorCode: string): Promise<void> {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      if (await pauseFormerAuthorClaim(client, job) || await releaseCheckRunClaim(client, job, errorCode)) {
        await client.query("COMMIT");
        return;
      }
      const failed = await client.query<{ family_id: string }>(
        `UPDATE agent_schedules
            SET status = 'failed', pause_requested = false, lease_token = NULL, lease_expires_at = NULL,
                dispatch_started_at = NULL, last_error_code = $3, updated_at = now()
          WHERE id = $1 AND status = 'leased' AND lease_token = $2
          RETURNING family_id`,
        [job.id, job.leaseToken, errorCode],
      );
      if (!failed.rows[0]) {
        throw new AppError("AGENT_SCHEDULE_LEASE_STALE", "Ошибка запуска уже неактуальна");
      }
      const run = (await client.query<{ check_revision: number | null; check_trigger: string | null }>(
        `UPDATE agent_schedule_runs
            SET status = 'failed', error_code = $4, completed_at = now(), updated_at = now(), check_position = NULL
          WHERE id = $1 AND schedule_id = $2 AND lease_token = $3
          RETURNING check_trigger, check_revision`,
        [job.runId, job.id, job.leaseToken, errorCode],
      )).rows[0];
      // What the last look found on the own day waits for the schedule to be started again.
      if (run !== undefined && run.check_trigger !== null) {
        await settleScheduleCheckRun(client, { now: new Date(), position: null, revision: run.check_revision, scheduleId: job.id, succeeded: false });
      }
      // A terminal run cannot call the run-bound reader, so discard its transient history copy.
      await client.query("DELETE FROM agent_schedule_history_snapshots WHERE run_id = $1", [job.runId]);
      await recordFailures(client, [{ family_id: failed.rows[0].family_id, id: job.id }], errorCode);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  completeOfferedRun: completeOfferedAgentScheduleRun,
  completeSilentRun: completeSilentAgentScheduleRun,
  failRun: failAgentScheduleRun,
  failRunByIdentityForNotification: failAgentScheduleRunByIdentityForNotification,
  failRunForNotification: failAgentScheduleRunForNotification,
  withdrawRun: withdrawAgentScheduleRun,
};
