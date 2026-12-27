/**
 * Scoped PostgreSQL agent schedule CRUD boundary.
 *
 * Exports:
 * - `AgentScheduleCreateInput` and `AgentScheduleUpdateInput`: validated mutation inputs.
 * - `agentScheduleRepository`: replay-safe create/list/update/delete/run-now operations.
 */
import type { PoolClient } from "pg";

import { adoptFormerAuthorSchedule } from "./agent-schedule-former-author.js";
import { AppError } from "../app-error.js";
import { database } from "../database.js";
import {
  isPauseOnlyUpdate,
  changedScheduleFields,
  isWakeupContentUpdate,
  requireAgentScheduleMaxRuns,
  requireScheduleLimitConsistency,
  requireScheduleLimitRemaining,
} from "./agent-schedule-limits.js";
import { requireIdleReviewUpdate } from "../schedule-checks/idle-review-update.js";
import type { FirstLookedCheck } from "../schedule-checks/schedule-check-contract.js";
import { requireOwnDay } from "../schedule-checks/schedule-check-input.js";
import { removeScheduleCheck, replaceScheduleCheck } from "../schedule-checks/schedule-check-store.js";
import { forgetSilence } from "../schedule-checks/schedule-silence-row.js";
import { advanceReactivatedSchedule } from "./agent-schedule-next-occurrence.js";
import {
  requireNoScheduleCreatedFromWakeup,
  requireOwnScheduleFromWakeup,
  requireWakeupScheduleUpdate,
} from "./agent-schedule-wakeup-update.js";
import type { AgentScheduleAuthorization } from "./agent-schedule-context.js";
import { recurrenceValues } from "./agent-schedule-recurrence.js";
import {
  type AgentScheduleExecutionContext,
  type AgentScheduleRecord,
  type AgentScheduleRecurrence,
  type AgentScheduleRow,
  type AgentScheduleScope,
  agentScheduleOperationHash,
  rowToAgentSchedule,
  rowToRecurrence,
} from "./agent-schedule-record.js";
import {
  findAgentScheduleById,
  listAgentSchedules,
} from "./agent-schedule-query-repository.js";
import {
  AGENT_SCHEDULE_COLUMNS,
  findAgentScheduleOperation,
  lockAgentScheduleOperation,
  requireAgentScheduleDestination,
  requireAgentScheduleMutationAccess,
  requireAgentScheduleTimezone,
  requireCurrentScheduleMembership,
  selectAgentSchedule,
} from "./agent-schedule-repository-helpers.js";
import {
  type AgentScheduleInputRecurrence,
  requireAgentScheduleDate,
  requireAgentSchedulePrompt,
  requireAgentScheduleRecurrence,
  requireAgentScheduleTitle,
  requireAgentScheduleUserRequest,
} from "./agent-schedule-validation.js";
import {
  type ConversationBinding,
  isConversationWakeupIdle,
  rebindConversationSchedule,
  requireCheckChangedInScheduleChat,
  requireConversationBinding,
  requireConversationCapacity,
  requireConversationRunLimit,
  requireExecutionContext,
} from "./agent-schedule-conversation.js";
import {
  type ExternalScheduleCapability,
  requireExternalScheduleHistoryWindowDays,
  requireUpdatedExternalScheduleCapabilities,
} from "./external-agent-schedule-policy.js";

export interface AgentScheduleCreateInput {
  /** What the server checks without the model, with what it saw at the first look. */
  check?: FirstLookedCheck;
  executionContext: AgentScheduleExecutionContext;
  maxRuns?: number | null;
  firstRunAt: Date;
  operationKey: string;
  recurrence: AgentScheduleInputRecurrence;
  scenarioPrompt: string;
  scope: Exclude<AgentScheduleScope, "group">;
  timezone: string;
  title: string;
  userRequest: string;
}

export interface AgentScheduleUpdateInput {
  /** null takes the check away. */
  check?: FirstLookedCheck | null;
  maxRuns?: number | null;
  capabilityAllowlist?: ExternalScheduleCapability[];
  enabled?: boolean;
  historyWindowDays?: number | null;
  nextRunAt?: Date;
  operationKey: string;
  recurrence?: AgentScheduleInputRecurrence;
  requiredScope?: AgentScheduleScope;
  scenarioPrompt?: string;
  title?: string;
  userRequest?: string;
}

export const agentScheduleRepository = {
  async create(
    auth: AgentScheduleAuthorization,
    input: AgentScheduleCreateInput,
  ): Promise<AgentScheduleRecord> {
    requireNoScheduleCreatedFromWakeup(auth.wakeupScheduleId);
    const title = requireAgentScheduleTitle(input.title);
    const userRequest = requireAgentScheduleUserRequest(input.userRequest);
    const scenarioPrompt = requireAgentSchedulePrompt(input.scenarioPrompt);
    const firstRunAt = requireAgentScheduleDate(input.firstRunAt);
    const recurrence = requireAgentScheduleRecurrence(input.recurrence);
    const recurrenceValue = recurrenceValues(recurrence);
    const maxRuns = requireAgentScheduleMaxRuns(input.maxRuns);
    requireScheduleLimitConsistency(maxRuns === undefined ? null : maxRuns, 0, { hasCheck: input.check !== undefined, kind: recurrence.kind });
    const conversation = requireExecutionContext(input.executionContext) === "conversation";
    if (conversation) requireConversationRunLimit(maxRuns);
    if (input.check !== undefined) requireOwnDay(recurrence, firstRunAt, new Date());
    const inputHash = agentScheduleOperationHash({
      ...input,
      // What the first look saw is no part of the request: a repeated call looks again and may see more.
      check: input.check?.spec,
      firstRunAt: firstRunAt.toISOString(),
      recurrence,
      scenarioPrompt,
      title,
      userRequest,
    });
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await requireCurrentScheduleMembership(client, auth);
      await lockAgentScheduleOperation(client, auth, input.operationKey);
      const replay = await findAgentScheduleOperation(
        client,
        auth,
        input.operationKey,
        "create",
        inputHash,
      );
      if (replay !== undefined) {
        if (!replay) throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Расписание уже удалено");
        const existing = await selectAgentSchedule(client, auth.familyId, replay);
        if (!existing) throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Расписание уже удалено");
        await client.query("COMMIT");
        return rowToAgentSchedule(existing);
      }
      const timezone = await requireAgentScheduleTimezone(client, input.timezone);
      requireAgentScheduleDestination(auth, input.scope);
      if (input.scope === "family") {
        const group = await client.query(
          `SELECT 1 FROM telegram_groups
           WHERE id = $1 AND family_id = $2 AND telegram_chat_id = $3 AND type = 'family_private'`,
          [auth.groupId, auth.familyId, auth.telegramChatId],
        );
        if (!group.rowCount) {
          throw new AppError(
            "AGENT_SCHEDULE_DESTINATION_INVALID",
            "Семейная группа больше не зарегистрирована",
          );
        }
      }
      let binding: ConversationBinding | null = null;
      if (conversation) {
        binding = await requireConversationBinding(client, auth);
        await requireConversationCapacity(client, auth.familyId, binding.ingressQueueId, null);
      }
      const inserted = await client.query<AgentScheduleRow>(
        `INSERT INTO agent_schedules
           (family_id, owner_user_id, author_user_id, group_id, scope, title,
            user_request, scenario_prompt, timezone, recurrence_kind,
            recurrence_interval, recurrence_days_of_week, recurrence_anchor_local, recurrence_anchor_at,
              next_run_at, telegram_chat_id, telegram_chat_type, message_thread_id, forum_topic_id, max_runs,
              execution_context, conversation_session_id, ingress_queue_id, home_topic_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                  $13::timestamptz AT TIME ZONE $9, $13, $13, $14, $15, $16::bigint, $17::bigint, $18,
                  $19, $20::uuid, $21::uuid,
                  (SELECT id FROM private_chat_topics WHERE $5::agent_schedule_scope = 'personal' AND $20::uuid IS NULL AND telegram_chat_id = $14::text AND message_thread_id = $17::bigint AND deleted_at IS NULL))
         RETURNING ${AGENT_SCHEDULE_COLUMNS}`,
        [
          auth.familyId,
          input.scope === "personal" ? auth.userId : null,
          auth.userId,
          input.scope === "personal" ? null : auth.groupId,
          input.scope,
          title,
          userRequest,
          scenarioPrompt,
          timezone,
          recurrenceValue.kind,
          recurrenceValue.interval,
          recurrenceValue.daysOfWeek,
          firstRunAt,
          auth.telegramChatId,
          auth.telegramChatType,
          // Of a private chat only a topic counts (#644): there both columns are the topic's number.
          input.scope === "personal" ? auth.forumTopicId : auth.messageThreadId,
          auth.forumTopicId,
          maxRuns === undefined ? null : maxRuns,
          input.executionContext,
          binding?.conversationSessionId ?? null,
          binding?.ingressQueueId ?? null,
        ],
      );
      let schedule = inserted.rows[0]!;
      if (input.check !== undefined) {
        await replaceScheduleCheck(client, schedule.id, input.check.spec, input.check.firstLook);
        schedule = (await selectAgentSchedule(client, auth.familyId, schedule.id))!;
      }
      await client.query(
        `INSERT INTO agent_schedule_operations
           (family_id, operation_key, operation_kind, input_hash, schedule_id)
         VALUES ($1, $2, 'create', $3, $4)`,
        [auth.familyId, input.operationKey, inputHash, schedule.id],
      );
      await client.query(
        `INSERT INTO audit_events (family_id, actor_user_id, event_type, subject_id, metadata)
         VALUES ($1, $2, 'agent_schedule.created', $3,
                 jsonb_build_object('scope', $4::text, 'recurrence', $5::text))`,
        [auth.familyId, auth.userId, schedule.id, input.scope, recurrenceValue.kind],
      );
      await client.query("COMMIT");
      return rowToAgentSchedule(schedule);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  async list(
    auth: AgentScheduleAuthorization,
    options: { cursor?: string; limit: number },
  ): ReturnType<typeof listAgentSchedules> {
    return await listAgentSchedules(auth, options);
  },

  async findById(
    auth: AgentScheduleAuthorization,
    id: string,
  ): Promise<AgentScheduleRecord | null> {
    return await findAgentScheduleById(auth, id);
  },

  async update(
    auth: AgentScheduleAuthorization,
    id: string,
    input: AgentScheduleUpdateInput,
  ): Promise<AgentScheduleRecord> {
    if (
      input.capabilityAllowlist === undefined &&
      input.check === undefined &&
      input.maxRuns === undefined &&
      input.enabled === undefined &&
      input.historyWindowDays === undefined &&
      input.nextRunAt === undefined &&
      input.recurrence === undefined &&
      input.scenarioPrompt === undefined &&
      input.title === undefined &&
      input.userRequest === undefined
    ) {
      throw new AppError("AGENT_SCHEDULE_UPDATE_INVALID", "Не указаны изменения расписания");
    }
    const title = input.title === undefined ? undefined : requireAgentScheduleTitle(input.title);
    const userRequest = input.userRequest === undefined
      ? undefined
      : requireAgentScheduleUserRequest(input.userRequest);
    const scenarioPrompt = input.scenarioPrompt === undefined
      ? undefined
      : requireAgentSchedulePrompt(input.scenarioPrompt);
    const nextRunAt = input.nextRunAt === undefined
      ? undefined
      : requireAgentScheduleDate(input.nextRunAt);
    const recurrence = input.recurrence === undefined
      ? undefined
      : requireAgentScheduleRecurrence(input.recurrence);
    const historyWindowDays = requireExternalScheduleHistoryWindowDays(input.historyWindowDays);
    const maxRuns = requireAgentScheduleMaxRuns(input.maxRuns);
    const inputHash = agentScheduleOperationHash({
      ...input,
      check: input.check === null ? null : input.check?.spec,
      nextRunAt: nextRunAt?.toISOString(),
      recurrence,
      historyWindowDays,
      scenarioPrompt,
      title,
      userRequest,
    });
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await lockAgentScheduleOperation(client, auth, input.operationKey);
      const replay = await findAgentScheduleOperation(client, auth, input.operationKey, "update", inputHash);
      if (replay) {
        const existing = await selectAgentSchedule(client, auth.familyId, replay);
        if (!existing) throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Расписание уже удалено");
        await client.query("COMMIT");
        return rowToAgentSchedule(existing);
      }
      let schedule = await selectAgentSchedule(client, auth.familyId, id);
      if (!schedule) throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Агентное расписание не найдено");
      if (schedule.scope === "group" && schedule.group_id !== null) {
        // Group administration locks the trust-zone row before cascading schedules; use the same order.
        await client.query("SELECT 1 FROM telegram_groups WHERE id = $1 FOR SHARE", [schedule.group_id]);
      }
      schedule = await selectAgentSchedule(client, auth.familyId, id, true);
      if (!schedule) throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Агентное расписание не найдено");
      await requireAgentScheduleMutationAccess(client, auth, schedule);
      if (input.requiredScope !== undefined && schedule.scope !== input.requiredScope) {
        throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Агентное расписание не найдено");
      }
      if (input.historyWindowDays !== undefined && schedule.scope !== "group") {
        throw new AppError(
          "AGENT_EXTERNAL_SCHEDULE_HISTORY_WINDOW_INVALID",
          "Окно истории доступно только для автоматизации внешней группы",
        );
      }
      const hasCheck = input.check === undefined ? schedule.watch !== null : input.check !== null;
      // A wake-up turn changes only what `agent-schedule-wakeup-update.ts` allows (#618).
      const fromWakeup = auth.wakeupScheduleId === undefined ? null : requireWakeupScheduleUpdate({
        id, maxRuns, nextRunAt, now: new Date(), recurrence,
        schedule: {
          completedRuns: schedule.completed_runs, hasCheck, maxRuns: schedule.max_runs, recurrenceKind: schedule.recurrence_kind,
          status: schedule.status,
        },
        userRequest, wakeupScheduleId: auth.wakeupScheduleId,
      });
      const pauseOnly = isPauseOnlyUpdate(input);
      // A separate run asked about a long silence may make its own schedule rarer (#638); otherwise it only pauses itself.
      const fromIdleReview = auth.scheduledRun !== undefined && !pauseOnly;
      if (fromIdleReview) {
        await requireIdleReviewUpdate(client, {
          changedFields: changedScheduleFields(input), check: input.check === null ? null : input.check?.spec,
          current: rowToRecurrence(schedule), looksIntoMail: schedule.watch?.kind === "mail", nextRunAt, recurrence, run: auth.scheduledRun!, scheduleId: id,
        });
      }
      const deferNextRun = fromWakeup?.deferNextRun === true || (fromIdleReview && nextRunAt !== undefined && schedule.status === "leased");
      // The wake-up turn of this very schedule may still fix its check, note, next check and limit while it runs.
      const ownRun = fromIdleReview || (auth.wakeupScheduleId === id && isWakeupContentUpdate(input));
      if (schedule.status === "leased" && !pauseOnly && !ownRun) {
        throw new AppError(
          "AGENT_SCHEDULE_RUN_IN_PROGRESS",
          "Запланированный сценарий сейчас выполняется. Повторите изменение после завершения",
        );
      }
      const nextRecurrence = recurrence ?? {
        ...(schedule.recurrence_kind === "weekly"
          ? { daysOfWeek: schedule.recurrence_days_of_week ?? [] }
          : {}),
        interval: schedule.recurrence_interval,
        kind: schedule.recurrence_kind,
      } as AgentScheduleRecurrence;
      const recurrenceValue = recurrenceValues(nextRecurrence);
      const nextMaxRuns = maxRuns === undefined ? schedule.max_runs : maxRuns;
      if (schedule.execution_context === "conversation") requireConversationRunLimit(nextMaxRuns);
      requireScheduleLimitConsistency(nextMaxRuns, schedule.completed_runs, { hasCheck, kind: nextRecurrence.kind });
      if (input.enabled === true) requireScheduleLimitRemaining(nextMaxRuns, schedule.completed_runs);
      const scheduleChanged = nextRunAt !== undefined || recurrence !== undefined;
      if (input.check !== undefined) requireCheckChangedInScheduleChat(auth, schedule);
      if (hasCheck && (scheduleChanged || input.check !== undefined)) requireOwnDay(nextRecurrence, nextRunAt ?? schedule.next_run_at, new Date());
      const capabilityAllowlist = await requireUpdatedExternalScheduleCapabilities(
        client,
        schedule,
        input.capabilityAllowlist,
      );
      if (input.enabled === true) await adoptFormerAuthorSchedule(client, auth, schedule);
      if (input.enabled === true && schedule.execution_context === "conversation") {
        await rebindConversationSchedule(client, auth, schedule);
      }
      const updated = await client.query<AgentScheduleRow>(
        `UPDATE agent_schedules
         SET title = $2,
             user_request = $3,
             scenario_prompt = $4,
             recurrence_kind = $5,
             recurrence_interval = $6,
             recurrence_days_of_week = $7,
              recurrence_anchor_local = CASE WHEN $8 THEN $9::timestamptz AT TIME ZONE timezone ELSE recurrence_anchor_local END,
              recurrence_anchor_at = CASE WHEN $8 THEN $9::timestamptz ELSE recurrence_anchor_at END,
             occurrence_index = CASE WHEN $8 THEN 0 ELSE occurrence_index END,
             -- A busy wake-up's own new time waits for its run's completion, which takes it (#618).
             next_run_at = CASE WHEN $8 AND NOT $14::boolean THEN $9 ELSE next_run_at END,
             requested_next_run_at = CASE WHEN $14::boolean THEN $9::timestamptz WHEN $8 THEN NULL ELSE requested_next_run_at END,
              -- An explicit new time outranks a "read" press (#480): the skip would swallow it.
              skipped_until = CASE WHEN $8 THEN NULL ELSE skipped_until END,
              skipped_at = CASE WHEN $8 THEN NULL ELSE skipped_at END,
              status = CASE WHEN status = 'leased' THEN status
                            WHEN $13::integer IS NOT NULL AND completed_runs >= $13 THEN 'completed'::agent_schedule_status
                            WHEN $10 = false THEN 'paused'::agent_schedule_status
                            WHEN $10 = true THEN 'active'::agent_schedule_status ELSE status END,
               pause_requested = CASE WHEN $10::boolean IS NULL THEN pause_requested ELSE (status = 'leased' AND $10 = false) END,
               max_runs = $13,
              attempts = CASE WHEN ($8 AND NOT $14) OR $10 = true THEN 0 ELSE attempts END,
              -- A person pausing a wake-up that paused by itself takes it off the agent's resume list.
              last_error_code = CASE WHEN $8 OR $10 = true THEN NULL
                                     WHEN $10 = false AND status = 'paused' AND execution_context = 'conversation' THEN NULL
                                     ELSE last_error_code END,
              history_window_days = $11,
              tool_allowlist = $12,
              updated_at = now()
         WHERE id = $1
         RETURNING ${AGENT_SCHEDULE_COLUMNS}`,
        [
          id,
          title ?? schedule.title,
          userRequest ?? schedule.user_request,
          scenarioPrompt ?? schedule.scenario_prompt,
          recurrenceValue.kind,
          recurrenceValue.interval,
          recurrenceValue.daysOfWeek,
          scheduleChanged,
          nextRunAt ?? schedule.next_run_at,
          input.enabled ?? null,
          historyWindowDays === undefined ? schedule.history_window_days : historyWindowDays,
          capabilityAllowlist ?? schedule.tool_allowlist,
          nextMaxRuns,
          deferNextRun,
        ],
      );
      // One that is active already may be about to run because it was asked to run now: that stays.
      if (input.enabled === true && schedule.status !== "active") {
        if (nextRunAt === undefined) await advanceReactivatedSchedule(client, id, nextRecurrence.kind);
        // Nobody looked while it stood: a look made before says nothing about the day that comes now.
        await client.query("UPDATE agent_schedule_checks SET taken_at = NULL, looked_at = NULL WHERE schedule_id = $1", [id]);
      }
      if (input.check === null) await removeScheduleCheck(client, id);
      else if (input.check !== undefined) await replaceScheduleCheck(client, id, input.check.spec, input.check.firstLook);
      // The person has just seen to the schedule: its silence so far says nothing about what they want now.
      const fromPerson = auth.wakeupScheduleId === undefined && auth.scheduledRun === undefined;
      if (fromPerson && !pauseOnly) await forgetSilence(client, id);
      // Who turned it off decides whether the person has to be told (`schedule-idle-notices.ts`).
      if (fromPerson && pauseOnly) await client.query("UPDATE agent_schedules SET idle_notice = NULL WHERE id = $1", [id]);
      if (!fromPerson && pauseOnly) {
        await client.query("UPDATE agent_schedule_runs SET paused_itself = true WHERE schedule_id = $1 AND status = 'running'", [id]);
      }
      updated.rows[0] = (await selectAgentSchedule(client, auth.familyId, id))!;
      await client.query(
        `INSERT INTO agent_schedule_operations
           (family_id, operation_key, operation_kind, input_hash, schedule_id)
         VALUES ($1, $2, 'update', $3, $4)`,
        [auth.familyId, input.operationKey, inputHash, id],
      );
      await client.query(
        `INSERT INTO audit_events (family_id, actor_user_id, event_type, subject_id, metadata)
         VALUES ($1, $2, 'agent_schedule.updated', $3, '{}'::jsonb)`,
        [auth.familyId, auth.userId, id],
      );
      await client.query("COMMIT");
      if (fromWakeup !== null && nextRunAt !== undefined) {
        console.info(JSON.stringify({
          code: "AGENT_SCHEDULE_WAKEUP_RESCHEDULED", nextRunAt: nextRunAt.toISOString(), recurrenceChanged: recurrence !== undefined,
          scheduleId: id, waitsForRun: deferNextRun,
        }));
      }
      return rowToAgentSchedule(updated.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  async delete(
    auth: AgentScheduleAuthorization,
    id: string,
    operationKey: string,
    requiredScope?: AgentScheduleScope,
  ): Promise<boolean> {
    requireOwnScheduleFromWakeup(auth.wakeupScheduleId, id);
    const inputHash = agentScheduleOperationHash({ id });
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await lockAgentScheduleOperation(client, auth, operationKey);
      const replay = await findAgentScheduleOperation(client, auth, operationKey, "delete", inputHash);
      if (replay !== undefined) {
        await client.query("COMMIT");
        return true;
      }
      const schedule = await selectAgentSchedule(client, auth.familyId, id, true);
      if (!schedule) throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Агентное расписание не найдено");
      await requireAgentScheduleMutationAccess(client, auth, schedule);
      if (requiredScope !== undefined && schedule.scope !== requiredScope) {
        throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Агентное расписание не найдено");
      }
      // A wake-up with no turn in progress goes away with its schedule: one still waiting in the chat
      // queue never started, and one whose observer was lost would otherwise keep it leased for good.
      if (schedule.status === "leased" && !await isConversationWakeupIdle(client, id)) {
        throw new AppError(
          "AGENT_SCHEDULE_RUN_IN_PROGRESS",
          "Запланированный сценарий сейчас выполняется. Повторите удаление после завершения",
        );
      }
      await client.query(
        `INSERT INTO agent_schedule_operations
           (family_id, operation_key, operation_kind, input_hash, schedule_id)
         VALUES ($1, $2, 'delete', $3, $4)`,
        [auth.familyId, operationKey, inputHash, id],
      );
      await client.query(
        `INSERT INTO audit_events (family_id, actor_user_id, event_type, subject_id, metadata)
         VALUES ($1, $2, 'agent_schedule.deleted', $3, jsonb_build_object('scope', $4::text))`,
        [auth.familyId, auth.userId, id, schedule.scope],
      );
      await client.query("DELETE FROM agent_schedules WHERE id = $1", [id]);
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  async runNow(
    auth: AgentScheduleAuthorization,
    id: string,
    operationKey: string,
    requiredScope?: AgentScheduleScope,
  ): Promise<AgentScheduleRecord> {
    requireOwnScheduleFromWakeup(auth.wakeupScheduleId, id);
    const inputHash = agentScheduleOperationHash({ id });
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await lockAgentScheduleOperation(client, auth, operationKey);
      const replay = await findAgentScheduleOperation(client, auth, operationKey, "run_now", inputHash);
      if (replay) {
        const existing = await selectAgentSchedule(client, auth.familyId, replay);
        if (!existing) throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Расписание уже удалено");
        await client.query("COMMIT");
        return rowToAgentSchedule(existing);
      }
      const schedule = await selectAgentSchedule(client, auth.familyId, id, true);
      if (!schedule) throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Агентное расписание не найдено");
      await requireAgentScheduleMutationAccess(client, auth, schedule);
      if (requiredScope !== undefined && schedule.scope !== requiredScope) {
        throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Агентное расписание не найдено");
      }
      if (schedule.status === "leased") {
        throw new AppError(
          "AGENT_SCHEDULE_RUN_IN_PROGRESS",
          "Запланированный сценарий уже выполняется",
        );
      }
      requireScheduleLimitRemaining(schedule.max_runs, schedule.completed_runs);
      await adoptFormerAuthorSchedule(client, auth, schedule);
      if (schedule.execution_context === "conversation") await rebindConversationSchedule(client, auth, schedule);
      await client.query(
        `UPDATE agent_schedules
            SET status = 'active', next_run_at = now(), attempts = 0,
                -- The day already set still comes: the run now is one more, not that one moved. A plain one-time schedule
                -- has nothing after its run.
                requested_next_run_at = CASE WHEN next_run_at > now() AND (recurrence_kind <> 'once' OR $2) THEN next_run_at
                                             -- Asked for twice before the first run began, or after its start failed.
                                             WHEN requested_next_run_at > now() THEN requested_next_run_at END,
                -- "Run it now" outranks a "read" press (#480): the skip would swallow the run.
                skipped_until = NULL, skipped_at = NULL,
                pause_requested = false, last_error_code = NULL, updated_at = now()
          WHERE id = $1`,
        [id, schedule.watch !== null],
      );
      await forgetSilence(client, id);
      await client.query(
        `INSERT INTO agent_schedule_operations
           (family_id, operation_key, operation_kind, input_hash, schedule_id)
         VALUES ($1, $2, 'run_now', $3, $4)`,
        [auth.familyId, operationKey, inputHash, id],
      );
      await client.query(
        `INSERT INTO audit_events (family_id, actor_user_id, event_type, subject_id, metadata)
         VALUES ($1, $2, 'agent_schedule.run_now', $3, '{}'::jsonb)`,
        [auth.familyId, auth.userId, id],
      );
      const started = (await selectAgentSchedule(client, auth.familyId, id))!;
      await client.query("COMMIT");
      return rowToAgentSchedule(started);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },
};
