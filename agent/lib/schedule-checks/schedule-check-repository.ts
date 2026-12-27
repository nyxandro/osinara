/**
 * PostgreSQL side of the checks the server makes for schedules without the model (#638).
 *
 * Exports:
 * - `DueScheduleCheck`: a check whose time came, with what it remembers and whose it is.
 * - `scheduleCheckRepository`: take due checks, find the chat's sandbox, save a quiet look, start a run on a find.
 *
 * Key constructs:
 * - Taking a check moves its next time and holds nothing: a quiet look creates no run and never leases the schedule, so the
 *   person may change it meanwhile. A crash costs one look, never an event: the position has not moved.
 * - A find becomes a run only while the schedule is free and, for a wake-up, its chat is quiet; otherwise the same find is
 *   met again a minute later.
 * - The schedule's own day waits for a look begun no earlier than that day (`agent-schedule-dispatch-repository.ts`): what
 *   happened in its last minutes would otherwise be lost for a one-time watch and told twice for the others. What that look
 *   finds goes to the own day's run itself.
 * - The position a find brings waits on the run and moves to the check when the run has ended (`schedule-check-store.ts`).
 */
import type { PoolClient } from "pg";

import type { JsonObject } from "../../runtime/json.js";
import {
  CLAIMABLE_SCHEDULE_COLUMNS, type ClaimableScheduleRow, claimedAgentSchedule, type ClaimedAgentSchedule, leaseSchedule,
} from "../agent-schedules/claimed-agent-schedule.js";
import { AGENT_SCHEDULE_DISPATCH_LEASE_MILLISECONDS } from "../agent-schedules/agent-schedule-config.js";
import { type LiveConversationSession, loadLiveConversationSession } from "../conversation-wakeups/conversation-live-session.js";
import { chatHasUpdates, enqueueConversationWakeup } from "../conversation-wakeups/conversation-wakeup-repository.js";
import { inTransaction } from "../conversation-wakeups/conversation-wakeup-transitions.js";
import { conversationCanonicalRouteToken } from "../conversation-wakeups/conversation-wakeup-turn.js";
import { idleReviewDue } from "./idle-review.js";
import { SILENCE_COLUMNS, type SilenceRow, silenceOf } from "./schedule-silence-row.js";
import type { ScheduleCheckKind } from "./schedule-check-contract.js";
import type { ScheduleCheckDecision, ScheduleCheckState, ScheduleCheckTrouble } from "./schedule-check-decision.js";
import { saveScheduleCheckLook } from "./schedule-check-store.js";
import { SCHEDULE_CHECK_JSON, scheduleWatch, type StoredScheduleCheck } from "./schedule-watch.js";

const MINUTE = 60_000;
/** How soon a find is met again when the schedule or its chat was busy. */
const BUSY_RETRY_MINUTES = 1;

export interface DueScheduleCheck {
  readonly authorUserId: string;
  readonly condition: string;
  readonly conversationSessionId: string | null;
  readonly executionContext: "conversation" | "isolated";
  readonly familyId: string;
  readonly forumTopicId: string | null;
  readonly groupId: string | null;
  readonly kind: ScheduleCheckKind;
  readonly messageThreadId: string | null;
  readonly revision: number;
  readonly role: "member" | "owner" | "recovery_owner";
  readonly scheduleId: string;
  readonly scope: "family" | "personal";
  readonly state: ScheduleCheckState;
  /** When this look was begun: it says nothing about what came later. */
  readonly takenAt: Date;
  readonly telegramChatId: string;
  readonly telegramChatType: "group" | "private" | "supergroup";
  readonly timezone: string;
}

interface DueRow {
  author_user_id: string; condition: string; conversation_session_id: string | null; execution_context: "conversation" | "isolated";
  family_id: string; forum_topic_id: string | null; group_id: string | null; interval_minutes: number; kind: ScheduleCheckKind;
  last_error_code: string | null; message_thread_id: string | null; position: JsonObject | null; quiet_checks: number; revision: number;
  role: DueScheduleCheck["role"]; schedule_id: string; scope: "family" | "personal"; taken_at: Date; telegram_chat_id: string;
  telegram_chat_type: DueScheduleCheck["telegramChatType"]; trouble: ScheduleCheckTrouble["kind"] | null; trouble_count: number;
  trouble_since: Date | null; trouble_told: boolean; timezone: string;
}

/** Whose schedule may be looked after now: the same gates its own day passes before a run. */
const WATCHED_SCHEDULE = `schedule.status = 'active' AND NOT schedule.pause_requested AND schedule.scope IN ('personal', 'family')
  AND (schedule.skipped_until IS NULL OR schedule.skipped_until <= $1)
  AND (schedule.max_runs IS NULL OR schedule.completed_runs < schedule.max_runs)
  AND (schedule.scope = 'personal' OR EXISTS (
    SELECT 1 FROM telegram_groups AS chat
     WHERE chat.id = schedule.group_id AND chat.family_id = schedule.family_id AND chat.telegram_chat_id = schedule.telegram_chat_id
       AND chat.type = 'family_private' AND chat.disconnected_at IS NULL))`;

function dueCheck(row: DueRow): DueScheduleCheck {
  return {
    authorUserId: row.author_user_id,
    condition: row.condition,
    conversationSessionId: row.conversation_session_id,
    executionContext: row.execution_context,
    familyId: row.family_id,
    forumTopicId: row.forum_topic_id,
    groupId: row.group_id,
    kind: row.kind,
    messageThreadId: row.message_thread_id,
    revision: row.revision,
    role: row.role,
    scheduleId: row.schedule_id,
    scope: row.scope,
    state: {
      everyMinutes: row.interval_minutes,
      position: row.position,
      quietChecks: row.quiet_checks,
      trouble: row.trouble === null ? null : {
        count: row.trouble_count, errorCode: row.last_error_code!, kind: row.trouble, since: row.trouble_since!, told: row.trouble_told,
      },
    },
    takenAt: row.taken_at,
    telegramChatId: row.telegram_chat_id,
    telegramChatType: row.telegram_chat_type,
    timezone: row.timezone,
  };
}

async function lookAgainSoon(client: PoolClient, check: Pick<DueScheduleCheck, "revision" | "scheduleId">, now: Date): Promise<void> {
  await client.query(
    "UPDATE agent_schedule_checks SET next_check_at = $3, taken_at = NULL, updated_at = $4 WHERE schedule_id = $1 AND revision = $2",
    [check.scheduleId, check.revision, new Date(now.getTime() + BUSY_RETRY_MINUTES * MINUTE), now],
  );
}

type StartableRow = ClaimableScheduleRow & SilenceRow & { ingress_queue_id: string | null };

export type ScheduleCheckStart =
  | { readonly kind: "busy" | "parked" | "queued" }
  /** The caller starts the run in a session of its own, as for the schedule's own day. */
  | { readonly job: ClaimedAgentSchedule; readonly kind: "isolated" };

export const scheduleCheckRepository = {
  async claimDue(options: { readonly limit: number; readonly now: Date }): Promise<DueScheduleCheck[]> {
    return await inTransaction(async (client) => {
      const due = await client.query<DueRow>(
        `WITH due AS (
           SELECT watched.schedule_id, schedule.author_user_id, schedule.conversation_session_id, schedule.execution_context,
                  schedule.family_id, schedule.forum_topic_id, schedule.group_id, schedule.message_thread_id, schedule.next_run_at, membership.role,
                  schedule.scope, schedule.telegram_chat_id, schedule.telegram_chat_type, schedule.timezone
             FROM agent_schedule_checks AS watched
             JOIN agent_schedules AS schedule ON schedule.id = watched.schedule_id
             JOIN family_memberships AS membership
               ON membership.family_id = schedule.family_id AND membership.user_id = schedule.author_user_id
            WHERE (watched.next_check_at <= $1 OR (
                    -- The own day has come: it waits for a look of its own, unless one is under way.
                    schedule.next_run_at <= $1 AND (watched.looked_at IS NULL OR watched.looked_at < schedule.next_run_at)
                    AND (watched.taken_at IS NULL OR watched.taken_at < schedule.next_run_at)
                  )) AND ${WATCHED_SCHEDULE}
            ORDER BY watched.next_check_at, watched.schedule_id
            LIMIT $2
            FOR UPDATE OF watched SKIP LOCKED
         )
         UPDATE agent_schedule_checks AS watched
            -- Until the look is over: a crash leaves the next one to its usual time.
            SET next_check_at = $1::timestamptz + make_interval(mins => watched.interval_minutes),
                -- The own day counts its wait from the first look taken for it, or a check that never ends would hold it forever.
                taken_at = CASE WHEN due.next_run_at <= $1 AND watched.taken_at >= due.next_run_at THEN watched.taken_at ELSE $1 END
           FROM due
          WHERE watched.schedule_id = due.schedule_id
          RETURNING watched.schedule_id::text, watched.kind, watched.condition, watched.interval_minutes, watched.revision,
                    watched.position, watched.quiet_checks, watched.trouble, watched.trouble_since, watched.trouble_count,
                    watched.trouble_told, watched.last_error_code, watched.taken_at, due.author_user_id::text, due.conversation_session_id::text,
                    due.execution_context, due.family_id::text, due.forum_topic_id::text, due.group_id::text,
                    due.message_thread_id::text, due.role, due.scope, due.telegram_chat_id, due.telegram_chat_type, due.timezone`,
        [options.now, options.limit],
      );
      return due.rows.map(dueCheck);
    });
  },

  /** The sandbox of the schedule's chat; null while the chat has no live conversation to take it from. */
  async chatSandbox(check: DueScheduleCheck): Promise<LiveConversationSession | null> {
    const live = async (messageThreadId: string | null, telegramForumTopicId: string | null) => await inTransaction((client) => loadLiveConversationSession(client, {
      baseContinuationToken: conversationCanonicalRouteToken({
        groupId: check.scope === "family" ? check.groupId : null, messageThreadId, telegramChatId: check.telegramChatId, telegramForumTopicId,
      }),
      // A separate scenario belongs to its chat, not to one conversation of it.
      ...(check.executionContext === "conversation" ? { conversationSessionId: check.conversationSessionId } : {}),
    }));
    // A person's separate scenario only writes to a topic (#644): nobody may have talked there, so the common chat's sandbox
    // comes first. A person who talks in topics alone has none there, and the topic's own serves.
    const onlyWritesToTopic = check.scope === "personal" && check.executionContext !== "conversation" && check.forumTopicId !== null;
    return (onlyWritesToTopic ? await live(null, null) : null) ?? await live(check.messageThreadId, check.forumTopicId);
  },

  /** A look that wakes nobody. */
  async save(check: DueScheduleCheck, decision: ScheduleCheckDecision, now: Date): Promise<void> {
    await inTransaction((client) => saveScheduleCheckLook(client, check, decision, now));
  },

  /** Leases the schedule for a run on what the check found, or leaves the find for a minute later. */
  async startRun(check: DueScheduleCheck, decision: ScheduleCheckDecision, now: Date): Promise<ScheduleCheckStart> {
    const wake = decision.wake;
    if (wake === null) throw new Error("AGENT_SCHEDULE_CHECK_NOTHING_FOUND: a run needs a find");
    return await inTransaction(async (client) => {
      const row = (await client.query<StartableRow>(
        `SELECT ${CLAIMABLE_SCHEDULE_COLUMNS}, ${SILENCE_COLUMNS("schedule")}, schedule.ingress_queue_id::text
           FROM agent_schedules AS schedule
           JOIN family_memberships AS membership
             ON membership.family_id = schedule.family_id AND membership.user_id = schedule.author_user_id
           JOIN users ON users.id = schedule.author_user_id
           JOIN agent_schedule_checks AS watched ON watched.schedule_id = schedule.id AND watched.revision = $3
          WHERE schedule.id = $2 AND ${WATCHED_SCHEDULE}
          FOR UPDATE OF schedule, watched`,
        [now, check.scheduleId, check.revision],
      )).rows[0];
      const ownDay = row !== undefined && row.next_run_at.getTime() <= now.getTime();
      // On its own day a wake-up queues behind the chat's messages, as it does without a find.
      const busy = row === undefined || (!ownDay && row.execution_context === "conversation" && row.ingress_queue_id !== null &&
        await chatHasUpdates(client, row.ingress_queue_id));
      const leaseToken = busy ? null : await leaseSchedule(client, check.scheduleId, {
        countsAttempt: ownDay, milliseconds: AGENT_SCHEDULE_DISPATCH_LEASE_MILLISECONDS, now,
      });
      if (row === undefined || leaseToken === null) {
        await lookAgainSoon(client, check, now);
        return { kind: "busy" };
      }
      await saveScheduleCheckLook(client, check, decision, now);
      const idleReview = idleReviewDue(silenceOf(row), { foundByCheck: !ownDay || wake.trigger === "fired", hasCheck: true, timezone: row.timezone }, now);
      const run = await client.query<{ id: string; scheduled_for: Date }>(
        `INSERT INTO agent_schedule_runs
           (schedule_id, family_id, scheduled_for, status, lease_token, check_trigger, check_output, check_position, check_revision,
            idle_review, person_must_hear, updated_at)
         VALUES ($1, $2, date_trunc('milliseconds', $10::timestamptz), 'claimed', $4, $5, $6, $7::jsonb, $8, $9, $11, $3)
         RETURNING id::text, scheduled_for`,
        [
          check.scheduleId, check.familyId, now, leaseToken, wake.trigger, wake.output,
          wake.position === null ? null : JSON.stringify(wake.position), check.revision, idleReview !== null,
          // The time of the own day marks its run (`claimed-agent-schedule.ts`).
          ownDay ? row.next_run_at : now, idleReview?.mustTellPerson ?? false,
        ],
      );
      const { id: runId, scheduled_for: scheduledFor } = run.rows[0]!;
      // As the look has just left it: with this trouble, or without the one it ended.
      const watched = (await client.query<{ watch: StoredScheduleCheck }>(
        `SELECT ${SCHEDULE_CHECK_JSON("schedule")} AS watch FROM agent_schedules AS schedule WHERE schedule.id = $1`, [check.scheduleId],
      )).rows[0]!;
      const job = claimedAgentSchedule(row, {
        found: { kind: check.kind, output: wake.output, trigger: wake.trigger },
        idleReview, leaseToken, ownDay, runId, scheduledFor, watch: scheduleWatch(watched.watch),
      });
      if (row.execution_context === "isolated") return { job, kind: "isolated" };
      return { kind: await enqueueConversationWakeup(client, job) };
    });
  },
};
