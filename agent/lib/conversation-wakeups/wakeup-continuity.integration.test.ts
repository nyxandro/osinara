/**
 * PostgreSQL integration tests: a long task does not stop by itself (#618).
 *
 * Constructs covered:
 * - A wake-up does not run in a conversation that waits to be replaced — it goes to its next time quietly — and moves
 *   into the new conversation when the chat's next message replaces it: by the person's request, after a failure or
 *   after a pause.
 * - A wake-up whose turn never started, or that failed before its hand-off, goes on at its next time instead of
 *   stopping: the run is written off, the schedule stays active, and a failure raises one incident per cause.
 * - A wake-up whose author is gone still ends.
 */
import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { AgentScheduleAuthorization } from "../agent-schedules/agent-schedule-context.js";
import { agentScheduleDispatchRepository } from "../agent-schedules/agent-schedule-dispatch-repository.js";
import { agentScheduleRepository } from "../agent-schedules/agent-schedule-repository.js";
import { closeDatabase, database } from "../database.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { telegramIngressRepository } from "../telegram-ingress-repository.js";
import { NO_BURSTS } from "../telegram-ingress.test-fixtures.js";
import { conversationWakeupRepository } from "./conversation-wakeup-repository.js";
import { conversationWakeupRunRepository } from "./conversation-wakeup-run-repository.js";
import { WAKEUP_NOT_STARTED_CODE } from "./conversation-wakeup-transitions.js";
import { conversationCanonicalRouteToken } from "./conversation-wakeup-turn.js";

const integrationTestsEnabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const integrationDatabaseUrl = process.env.DATABASE_URL;
if (integrationTestsEnabled && (!integrationDatabaseUrl || !new URL(integrationDatabaseUrl).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
}
const describeWithDatabase = integrationTestsEnabled ? describe : describe.skip;
const LEASE = 60_000;

describeWithDatabase("a long task that does not stop by itself", () => {
  let auth: AgentScheduleAuthorization;
  let familyId: string;
  let sessionId: string;
  let userId: string;

  async function createWakeup() {
    return await agentScheduleRepository.create(auth, {
      executionContext: "conversation",
      firstRunAt: new Date(Date.now() - 60_000),
      maxRuns: 20,
      operationKey: `create-${Math.random()}`,
      recurrence: { interval: 1, kind: "daily" },
      scenarioPrompt: "Состояние: ждём ответа магазина",
      scope: "personal",
      timezone: "Europe/Moscow",
      title: "Возврат",
      userRequest: "Вернуть деньги за наушники",
    });
  }

  async function queueDue() {
    const [job] = await agentScheduleDispatchRepository.claimDue({ leaseMilliseconds: LEASE, limit: 10, now: new Date() });
    expect(job?.executionContext).toBe("conversation");
    expect(await conversationWakeupRepository.enqueue(job!)).toBe("queued");
    return job!;
  }

  async function state(id: string) {
    return (await database().query<{
      conversation_session_id: string; last_error_code: string | null; later: boolean; status: string;
    }>(
      `SELECT status, last_error_code, conversation_session_id::text, next_run_at > now() AS later
         FROM agent_schedules WHERE id = $1`,
      [id],
    )).rows[0]!;
  }

  beforeEach(async () => {
    await database().query(
      `TRUNCATE telegram_ingress_wakeups, agent_schedule_runs, agent_schedule_operations, agent_schedules,
         telegram_turn_interjections, telegram_ingress_ignored_updates,
         telegram_ingress_updates, telegram_ingress_continuation_aliases, telegram_ingress_queues, telegram_final_deliveries,
         conversation_session_routes, conversation_sessions, conversation_route_generations,
         application_conversations, family_memberships, users, families, operational_incidents, agent_session_state CASCADE`,
    );
    familyId = (await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Дела') RETURNING id")).rows[0]!.id;
    userId = (await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ('101', 'Владелец') RETURNING id",
    )).rows[0]!.id;
    await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')", [familyId, userId]);
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: "101::", familyId, groupId: null, kind: "canonical", now: new Date(),
      scope: "personal", telegramForumTopicId: null, userId,
    });
    sessionId = session.id;
    await sessionRepository.bindAgentSession(sessionId, "ses_agent_1");
    await telegramIngressRepository.enqueue({
      continuationKey: "101::",
      payload: {
        message: { chat: { id: 101, type: "private" }, from: { id: 101, is_bot: false }, message_id: 1000, text: "дело" },
        update_id: 1000,
      },
      updateId: "1000",
    });
    const claim = await telegramIngressRepository.claimNext(LEASE, NO_BURSTS);
    await telegramIngressRepository.complete(claim!.updateId, claim!.leaseToken);
    auth = {
      applicationSessionId: sessionId, familyId, forumTopicId: null, groupId: null, groupType: null,
      messageThreadId: null, role: "owner", telegramChatId: "101", telegramChatType: "private",
      telegramUpdateId: "1000", telegramUserId: "101", userId,
    };
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it("waits for the new conversation instead of running in one that waits to be replaced", async () => {
    const schedule = await createWakeup();
    const job = await queueDue();
    // «Начать заново», or a failure that broke the conversation: the new one starts only with the next message.
    // A turn in the old one could fail on the same history again, at the model's cost, run after run.
    await database().query("UPDATE conversation_sessions SET rotation_requested_at = now() WHERE id = $1", [sessionId]);

    const claim = await conversationWakeupRepository.claimNext(LEASE);
    expect(await conversationWakeupRepository.prepare(claim!, conversationCanonicalRouteToken)).toEqual({ kind: "withdrawn" });

    expect(await state(schedule.id)).toMatchObject({
      last_error_code: "AGENT_SCHEDULE_CONVERSATION_ROTATING", later: true, status: "active",
    });
    expect((await database().query("SELECT 1 FROM agent_schedule_runs WHERE id = $1", [job.runId])).rowCount).toBe(0);
    expect((await database().query("SELECT 1 FROM operational_incidents")).rowCount).toBe(0);
  });

  it("moves into the new conversation when the chat's next message replaces the old one", async () => {
    const schedule = await createWakeup();
    await database().query("UPDATE conversation_sessions SET rotation_requested_at = now() WHERE id = $1", [sessionId]);

    const replaced = await sessionRepository.prepareTurn({
      baseContinuationToken: "101::", familyId, groupId: null, kind: "canonical", now: new Date(),
      scope: "personal", telegramForumTopicId: null, userId,
    });

    expect(replaced.id).not.toBe(sessionId);
    expect(await state(schedule.id)).toMatchObject({ conversation_session_id: replaced.id, status: "active" });
    await sessionRepository.bindAgentSession(replaced.id, "ses_agent_2");
    await queueDue();
    const claim = await conversationWakeupRepository.claimNext(LEASE);
    expect(await conversationWakeupRepository.prepare(claim!, conversationCanonicalRouteToken))
      .toMatchObject({ kind: "ready", wakeup: { agentSessionId: "ses_agent_2", applicationSessionId: replaced.id } });
  });

  it("starts in the new conversation when it was queued before the old one was replaced", async () => {
    const schedule = await createWakeup();
    const job = await queueDue();
    await database().query("UPDATE conversation_sessions SET rotation_requested_at = now() WHERE id = $1", [sessionId]);
    // The person's message is ahead of the wake-up in the chat's queue and replaces the conversation first.
    const replaced = await sessionRepository.prepareTurn({
      baseContinuationToken: "101::", familyId, groupId: null, kind: "canonical", now: new Date(),
      scope: "personal", telegramForumTopicId: null, userId,
    });
    await sessionRepository.bindAgentSession(replaced.id, "ses_agent_2");

    const claim = await conversationWakeupRepository.claimNext(LEASE);
    expect(await conversationWakeupRepository.prepare(claim!, conversationCanonicalRouteToken))
      .toMatchObject({ kind: "ready", wakeup: { applicationSessionId: replaced.id, scheduleId: schedule.id } });
    await conversationWakeupRepository.bindDispatch(database(), claim!, {
      admissionDeadlineAt: new Date(Date.now() + 60_000), id: randomUUID(), sessionId: "ses_agent_2", turnId: "turn_wakeup",
    });
    await expect(conversationWakeupRunRepository.admitTurn({
      applicationSessionId: replaced.id, agentSessionId: "ses_agent_2", agentTurnId: "turn_2", runId: job.runId,
    })).resolves.toBeUndefined();
  });

  it("goes on at its next time when its turn never started", async () => {
    const schedule = await createWakeup();
    await queueDue();
    const claim = await conversationWakeupRepository.claimNext(LEASE);
    await conversationWakeupRepository.prepare(claim!, conversationCanonicalRouteToken);
    await conversationWakeupRepository.bindDispatch(database(), claim!, {
      admissionDeadlineAt: new Date(Date.now() + 60_000), id: randomUUID(), sessionId: "ses_agent_1", turnId: "turn_wakeup",
    });

    expect(await conversationWakeupRepository.withdrawNotStarted(claim!, WAKEUP_NOT_STARTED_CODE)).toBe(true);

    expect(await state(schedule.id)).toMatchObject({ last_error_code: WAKEUP_NOT_STARTED_CODE, later: true, status: "active" });
  });

  it("goes on at its next time when it failed before its hand-off, and reports the failure once a day", async () => {
    const schedule = await createWakeup();
    const job = await queueDue();
    const claim = await conversationWakeupRepository.claimNext(LEASE);

    await conversationWakeupRepository.fail(claim!, { code: "AGENT_SANDBOX_RUNNER_UNAVAILABLE", message: "runner down" });

    expect(await state(schedule.id)).toMatchObject({ last_error_code: "AGENT_SANDBOX_RUNNER_UNAVAILABLE", later: true, status: "active" });
    const run = await database().query("SELECT status FROM agent_schedule_runs WHERE id = $1", [job.runId]);
    expect(run.rows[0]).toEqual({ status: "failed" });
    // One incident for the wake-up and the cause a day: a failure that repeats at every run does not flood the owner.
    const incidents = await database().query(
      "SELECT code FROM operational_incidents WHERE operation_key = $1",
      [`schedule-skip:${schedule.id}:AGENT_SANDBOX_RUNNER_UNAVAILABLE:${new Date().toISOString().slice(0, 10)}`],
    );
    expect(incidents.rows).toEqual([{ code: "AGENT_SCHEDULE_EXECUTION_FAILED" }]);

    await database().query("UPDATE agent_schedules SET next_run_at = now() - interval '1 second' WHERE id = $1", [schedule.id]);
    await queueDue();
    const again = await conversationWakeupRepository.claimNext(LEASE);
    await conversationWakeupRepository.fail(again!, { code: "AGENT_SANDBOX_RUNNER_UNAVAILABLE", message: "runner down" });
    expect((await database().query("SELECT count(*)::int AS count FROM operational_incidents")).rows[0]).toEqual({ count: 1 });
  });

  it("waits paused, without an alert, when the owner took its author out of the family (#642)", async () => {
    const schedule = await createWakeup();
    await queueDue();
    await database().query("DELETE FROM family_memberships WHERE user_id = $1", [userId]);
    const claim = await conversationWakeupRepository.claimNext(LEASE);

    expect(await conversationWakeupRepository.prepare(claim!, conversationCanonicalRouteToken)).toEqual({ kind: "withdrawn" });
    expect(await state(schedule.id)).toMatchObject({ last_error_code: null, status: "paused" });
    expect((await database().query("SELECT count(*)::int AS count FROM operational_incidents")).rows[0]).toEqual({ count: 0 });
  });
});
