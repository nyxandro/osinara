/**
 * A schedule's check over PostgreSQL, from a look to the end of the run it starts (#638).
 *
 * Constructs covered, for a wake-up in the conversation and for a separate scenario alike:
 * - A quiet look changes the check alone: no run, no spent limit, the schedule and its own day untouched.
 * - A find starts one run that carries it; it counts as seen when the run has ended with a result, and the own day — a
 *   daily, weekly or monthly one — stays where the agent set it.
 * - A run that failed, was never started or was cut by a crash leaves the find to be met again, later each time.
 * - The own day comes after a look begun no earlier, and what that look finds is that day's own run; a check that cannot
 *   finish holds the day only for some minutes. A find before that day waits a minute while the chat has a message to answer.
 * - Saying that the server cannot look spends no run of the limit; a start that failed leaves the schedule going.
 * - A look or a run begun under a former condition does not write into the new one; the same condition at another pace goes
 *   on from where it was.
 * - Nothing is looked after for a paused schedule, one out of runs, a former member or a disconnected group.
 * - "Run it now" is one more run, asked for once or twice: the day already set still comes, also when that run does not.
 */
import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentScheduleAuthorization } from "../agent-schedules/agent-schedule-context.js";
import { agentScheduleDispatchRepository as dispatch } from "../agent-schedules/agent-schedule-dispatch-repository.js";
import { startClaimedAgentSchedule } from "../agent-schedules/agent-schedule-dispatcher.js";
import type { AgentScheduleRecurrence } from "../agent-schedules/agent-schedule-record.js";
import { agentScheduleRepository as schedules } from "../agent-schedules/agent-schedule-repository.js";
import { conversationWakeupRepository } from "../conversation-wakeups/conversation-wakeup-repository.js";
import { conversationWakeupRunRepository } from "../conversation-wakeups/conversation-wakeup-run-repository.js";
import { conversationCanonicalRouteToken } from "../conversation-wakeups/conversation-wakeup-turn.js";
import { closeDatabase, database } from "../database.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { telegramIngressRepository } from "../telegram-ingress-repository.js";
import { NO_BURSTS } from "../telegram-ingress.test-fixtures.js";
import type { ScheduleCheckResult } from "./schedule-check-contract.js";
import { decideScheduleCheck } from "./schedule-check-decision.js";
import { type DueScheduleCheck, scheduleCheckRepository as checks } from "./schedule-check-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Нужна отдельная БД *_test");
}
const LEASE = 60_000;
const DAY = 24 * 60 * 60_000;
const AGENT_SESSION = "ses_agent_1";
const inMinutes = (count: number) => new Date(Date.now() + count * 60_000);
const FOUND: ScheduleCheckResult = { kind: "found", output: "new letters: 1\nid reply", position: { seen: ["reply"] } };

(enabled ? describe : describe.skip).each(["conversation", "isolated"] as const)("a schedule's check in %s", (executionContext) => {
  let auth: AgentScheduleAuthorization;
  let updates = 1_000;

  async function message(): Promise<void> {
    updates += 1;
    await telegramIngressRepository.enqueue({
      continuationKey: "101::",
      payload: { message: { chat: { id: 101, type: "private" }, from: { id: 101, is_bot: false }, message_id: updates, text: "вопрос" }, update_id: updates },
      updateId: String(updates),
    });
  }

  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    await database().query("TRUNCATE families, users, telegram_ingress_queues, agent_session_state, operational_incidents CASCADE");
    const familyId = (await database().query("INSERT INTO families(name) VALUES ('Проверки') RETURNING id")).rows[0].id;
    const userId = (await database().query("INSERT INTO users(telegram_user_id, display_name) VALUES ('101', 'Владелец') RETURNING id")).rows[0].id;
    await database().query("INSERT INTO family_memberships(family_id, user_id, role) VALUES ($1, $2, 'owner')", [familyId, userId]);
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: "101::", familyId, groupId: null, kind: "canonical", now: new Date(), scope: "personal", telegramForumTopicId: null, userId,
    });
    await sessionRepository.bindAgentSession(session.id, AGENT_SESSION);
    await message();
    const claim = await telegramIngressRepository.claimNext(LEASE, NO_BURSTS);
    await telegramIngressRepository.complete(claim!.updateId, claim!.leaseToken);
    auth = {
      applicationSessionId: session.id, familyId, forumTopicId: null, groupId: null, groupType: null, messageThreadId: null, role: "owner",
      telegramChatId: "101", telegramChatType: "private", telegramUpdateId: String(updates), telegramUserId: "101", userId,
    };
  });
  afterAll(closeDatabase);

  async function create(overrides: Partial<Parameters<typeof schedules.create>[1]> = {}) {
    return await schedules.create(auth, {
      check: { firstLook: { at: inMinutes(-10), position: { seen: [] } }, spec: { condition: "from:shop.example", everyMinutes: 5, kind: "mail" } },
      executionContext, firstRunAt: inMinutes(20 * 24 * 60), maxRuns: 5, operationKey: randomUUID(), recurrence: { interval: 1, kind: "monthly" },
      scenarioPrompt: "Прочитай письмо и перескажи", scope: "personal", timezone: "Europe/Moscow", title: "Письма магазина", userRequest: "Скажи, когда ответят",
      ...overrides,
    });
  }

  const due = async (now = new Date()) => await checks.claimDue({ limit: 10, now });
  async function look(result: ScheduleCheckResult, now = new Date()): Promise<{ check: DueScheduleCheck; start: string }> {
    const [check] = await due(now);
    expect(check).toBeDefined();
    const decision = decideScheduleCheck(check!.state, result, now);
    if (decision.wake === null) {
      await checks.save(check!, decision, now);
      return { check: check!, start: "none" };
    }
    const started = await checks.startRun(check!, decision, now);
    if (started.kind === "isolated") {
      await startClaimedAgentSchedule(async () => ({ sessionId: `scenario-${started.job.runId}` }), started.job, now);
    }
    return { check: check!, start: started.kind };
  }

  /** Brings the run to its end the way its own turn would. */
  async function finish(end: "failed" | "silent"): Promise<void> {
    const run = (await database().query<{ agent_session_id: string; application_session_id: string; id: string }>(
      "SELECT id::text, application_session_id::text, agent_session_id FROM agent_schedule_runs WHERE status IN ('claimed', 'dispatching', 'running') ORDER BY created_at DESC LIMIT 1",
    )).rows[0]!;
    if (executionContext === "isolated") {
      if (end === "silent") await dispatch.completeSilentRun(run.application_session_id, run.agent_session_id, new Date());
      else await dispatch.failRun(run.application_session_id, run.agent_session_id, "AGENT_MODEL_CALL_FAILED", new Date());
      return;
    }
    const claim = await conversationWakeupRepository.claimNext(LEASE);
    expect(await conversationWakeupRepository.prepare(claim!, conversationCanonicalRouteToken)).toMatchObject({ kind: "ready" });
    await conversationWakeupRepository.bindDispatch(database(), claim!, {
      admissionDeadlineAt: inMinutes(5), id: randomUUID(), sessionId: AGENT_SESSION, turnId: `turn_${run.id}`,
    });
    const turn = { agentSessionId: AGENT_SESSION, agentTurnId: `turn_${run.id}`, applicationSessionId: auth.applicationSessionId!, runId: run.id };
    await conversationWakeupRunRepository.admitTurn(turn);
    await conversationWakeupRunRepository.finishTurn({
      ...turn, completedAt: new Date(), end: end === "silent" ? { askedPerson: false, kind: "ended" } : { code: "AGENT_MODEL_CALL_FAILED", kind: "failed" },
    });
    await conversationWakeupRepository.complete(claim!, AGENT_SESSION);
  }

  async function state(id: string) {
    return (await database().query(
      `SELECT schedule.status::text, schedule.completed_runs, schedule.next_run_at, watched.position, watched.quiet_checks, watched.retries,
              round(extract(epoch FROM watched.next_check_at - now()) / 60)::integer AS next_check_minutes,
              watched.last_found_at IS NOT NULL AS found_before,
              (SELECT count(*)::integer FROM agent_schedule_runs WHERE schedule_id = schedule.id) AS runs
         FROM agent_schedules schedule JOIN agent_schedule_checks watched ON watched.schedule_id = schedule.id WHERE schedule.id = $1`,
      [id],
    )).rows[0];
  }

  it("leaves everything but the check alone after a quiet look", async () => {
    const schedule = await create();
    const before = await state(schedule.id);

    expect((await look({ kind: "quiet", position: { seen: ["own"] } })).start).toBe("none");

    expect(await state(schedule.id)).toMatchObject({
      completed_runs: 0, next_check_minutes: 5, next_run_at: before.next_run_at, position: { seen: ["own"] }, quiet_checks: 1, runs: 0, status: "active",
    });
    expect(await due()).toEqual([]);
  });

  it("starts one run on a find, counts it as seen when the run has ended, and keeps the own day", async () => {
    const schedule = await create();
    const ownDay = (await state(schedule.id)).next_run_at;

    expect((await look(FOUND)).start).toBe(executionContext === "isolated" ? "isolated" : "queued");
    expect(await state(schedule.id)).toMatchObject({ position: { seen: [] }, runs: 1, status: "leased" });
    // While the run goes on, nobody looks: what comes meanwhile is found after it, in one more run.
    expect(await due(inMinutes(10))).toEqual([]);

    await finish("silent");
    expect(await state(schedule.id)).toMatchObject({
      completed_runs: 1, found_before: true, next_check_minutes: 5, next_run_at: ownDay, position: { seen: ["reply"] }, quiet_checks: 0, retries: 0, status: "active",
    });
  });

  it.each<[AgentScheduleRecurrence, number]>([
    [{ interval: 1, kind: "daily" }, 1], [{ daysOfWeek: [3], interval: 1, kind: "weekly" }, 6], [{ interval: 1, kind: "monthly" }, 30], [{ kind: "once" }, 2],
  ])("keeps an own day of the rhythm %o after a letter that came before it", async (recurrence, days) => {
    const firstRunAt = new Date(Date.now() + days * DAY);
    const schedule = await create({ firstRunAt, recurrence });
    await look(FOUND);
    await finish("silent");

    expect(await state(schedule.id)).toMatchObject({ completed_runs: 1, next_run_at: firstRunAt, status: "active" });
  });

  it("finds the same again after a run that failed, later each time", async () => {
    const schedule = await create();
    await look(FOUND);
    await finish("failed");
    expect(await state(schedule.id)).toMatchObject({ completed_runs: 0, next_check_minutes: 10, position: { seen: [] }, retries: 1, status: "active" });

    const again = await look(FOUND, inMinutes(11));
    expect(again.check.state.position).toEqual({ seen: [] });
    await finish("failed");
    expect(await state(schedule.id)).toMatchObject({ next_check_minutes: 20, retries: 2 });
    await look(FOUND, inMinutes(21));
    await finish("silent");
    expect(await state(schedule.id)).toMatchObject({ completed_runs: 1, position: { seen: ["reply"] }, retries: 0 });
  });

  it("finds the same again when a crash cut the start", async () => {
    const schedule = await create();
    const [check] = await due();
    const started = await checks.startRun(check!, decideScheduleCheck(check!.state, FOUND, new Date()), new Date());
    if (started.kind !== "isolated") {
      // A queued wake-up survives a crash by itself: its item is claimed again.
      expect(started.kind).toBe("queued");
      return;
    }
    await dispatch.claimDue({ leaseMilliseconds: LEASE, limit: 10, now: inMinutes(11) });

    expect(await state(schedule.id)).toMatchObject({ position: { seen: [] }, retries: 1, runs: 0, status: "active" });
    expect((await look(FOUND, inMinutes(30))).start).toBe("isolated");
  });

  /** The own day has come a moment ago. */
  async function ownDayComes(id: string): Promise<Date> {
    return (await database().query<{ next_run_at: Date }>(
      "UPDATE agent_schedules SET next_run_at = date_trunc('milliseconds', now()) WHERE id = $1 RETURNING next_run_at", [id],
    )).rows[0]!.next_run_at;
  }
  const ownDayRuns = async (now = new Date()) => await dispatch.claimDue({ leaseMilliseconds: LEASE, limit: 10, now });
  async function start(job: Awaited<ReturnType<typeof ownDayRuns>>[number]): Promise<void> {
    if (executionContext === "isolated") await startClaimedAgentSchedule(async () => ({ sessionId: `scenario-${job.runId}` }), job, new Date());
    else await conversationWakeupRepository.enqueue(job);
  }

  it("lets the own day come only after a look of its own, and does not wait for a check that cannot finish", async () => {
    const schedule = await create();
    await look({ kind: "quiet", position: { seen: [] } });
    await ownDayComes(schedule.id);
    await expect(ownDayRuns()).resolves.toEqual([]);

    // Not due by its own pace, yet looked at once more.
    expect((await look({ kind: "quiet", position: { seen: ["own"] } })).start).toBe("none");
    await expect(ownDayRuns()).resolves.toMatchObject([{ found: null, id: schedule.id, ownDay: { laterDayKept: false } }]);

    await database().query("UPDATE agent_schedules SET status = 'active', lease_token = NULL, lease_expires_at = NULL");
    await database().query("DELETE FROM agent_schedule_runs");
    await ownDayComes(schedule.id);
    await due();
    await expect(ownDayRuns(inMinutes(5))).resolves.toEqual([]);
    // Taken again by its own pace meanwhile, the look does not put the day off once more.
    await due(inMinutes(6));
    await expect(ownDayRuns(inMinutes(11))).resolves.toHaveLength(1);
  });

  it("looks before an own day that is long past, as after a pause or a stop of the application", async () => {
    const schedule = await create({ recurrence: { kind: "once" } });
    await look({ kind: "quiet", position: { seen: [] } });
    await schedules.update(auth, schedule.id, { enabled: false, operationKey: "off" });
    await database().query("UPDATE agent_schedules SET next_run_at = now() + interval '1 minute'");
    await schedules.update(auth, schedule.id, { enabled: true, operationKey: "on" });
    const later = inMinutes(7 * 24 * 60);
    await expect(ownDayRuns(later)).resolves.toEqual([]);

    expect((await look(FOUND, later)).start).toBe(executionContext === "isolated" ? "isolated" : "queued");
    await finish("silent");
    expect(await state(schedule.id)).toMatchObject({ position: { seen: ["reply"] }, status: "completed" });
  });

  it("looks anew after a pause that came between the look and the run", async () => {
    const schedule = await create();
    await ownDayComes(schedule.id);
    await look({ kind: "quiet", position: { seen: [] } });
    await schedules.update(auth, schedule.id, { enabled: false, operationKey: "off" });
    await schedules.update(auth, schedule.id, { enabled: true, operationKey: "on" });

    await expect(ownDayRuns(inMinutes(1))).resolves.toEqual([]);
    await look({ kind: "quiet", position: { seen: [] } }, inMinutes(1));
    await expect(ownDayRuns(inMinutes(2))).resolves.toHaveLength(1);
  });

  it("calls the run asked for now the last one when it uses up the limit", async () => {
    const schedule = await create({ maxRuns: 1, recurrence: { kind: "once" } });
    await schedules.runNow(auth, schedule.id, "now");
    await look({ kind: "quiet", position: { seen: [] } }, inMinutes(1));
    await expect(ownDayRuns(inMinutes(1))).resolves.toMatchObject([{ ownDay: { laterDayKept: false } }]);
  });

  it("keeps the day behind a run asked for now that was paused while it waited in the chat", async () => {
    if (executionContext === "isolated") return;
    const firstRunAt = new Date(Date.now() + 6 * 60 * 60_000);
    const schedule = await create({ firstRunAt, recurrence: { kind: "once" } });
    await schedules.runNow(auth, schedule.id, "now");
    await look({ kind: "quiet", position: { seen: [] } }, inMinutes(1));
    const [job] = await ownDayRuns(inMinutes(1));
    await conversationWakeupRepository.enqueue(job!);
    await schedules.update(auth, schedule.id, { enabled: false, operationKey: "off" });
    const claim = await conversationWakeupRepository.claimNext(LEASE);
    await expect(conversationWakeupRepository.prepare(claim!, conversationCanonicalRouteToken)).resolves.toEqual({ kind: "withdrawn" });

    await expect(schedules.update(auth, schedule.id, { enabled: true, operationKey: "on" })).resolves.toMatchObject({ nextRunAt: firstRunAt.toISOString(), status: "active" });
  });

  it("looks again before the own day whose run a crash cut, instead of losing what it had found", async () => {
    if (executionContext === "conversation") return;
    const schedule = await create({ recurrence: { kind: "once" } });
    await ownDayComes(schedule.id);
    const [check] = await due();
    expect((await checks.startRun(check!, decideScheduleCheck(check!.state, FOUND, new Date()), new Date())).kind).toBe("isolated");

    // The lease ran out: the find is not replaced by a run that says nothing came.
    await expect(ownDayRuns(inMinutes(11))).resolves.toEqual([]);
    expect((await look(FOUND, inMinutes(12))).start).toBe("isolated");
    await finish("silent");
    expect(await state(schedule.id)).toMatchObject({ position: { seen: ["reply"] }, status: "completed" });
  });

  it.each([[{ kind: "once" }, "completed"], [{ interval: 1, kind: "monthly" }, "active"]] as [AgentScheduleRecurrence, string][])(
    "gives what the last look before the own day found to that day's own run: %o", async (recurrence, status) => {
      const schedule = await create({ recurrence });
      const ownDay = await ownDayComes(schedule.id);
      expect((await look(FOUND)).start).toBe(executionContext === "isolated" ? "isolated" : "queued");
      expect((await database().query("SELECT scheduled_for, check_output FROM agent_schedule_runs")).rows).toEqual([{ check_output: "new letters: 1\nid reply", scheduled_for: ownDay }]);
      await finish("silent");

      const after = await state(schedule.id);
      expect(after).toMatchObject({ completed_runs: 1, position: { seen: ["reply"] }, status });
      if (status === "active") expect(after.next_run_at.getTime()).toBeGreaterThan(Date.now() + 15 * DAY);
      await expect(ownDayRuns(inMinutes(12))).resolves.toEqual([]);
    },
  );

  it("spends no run of the limit on saying that it cannot look", async () => {
    const schedule = await create({ maxRuns: 1 });
    await look({ errorCode: "AGENT_MAIL_ACCESS_LOST", kind: "access_lost" });
    await finish("silent");
    expect(await state(schedule.id)).toMatchObject({ completed_runs: 0, status: "active" });

    await look(FOUND, inMinutes(61));
    await finish("silent");
    expect(await state(schedule.id)).toMatchObject({ completed_runs: 1, position: { seen: ["reply"] }, status: "completed" });
  });

  it("writes nothing of a removed check into the one set in its place", async () => {
    const schedule = await create();
    await look(FOUND);
    const wakeup = { ...auth, wakeupScheduleId: schedule.id };
    await schedules.update(wakeup, schedule.id, { check: null, operationKey: "off" });
    await schedules.update(wakeup, schedule.id, {
      check: { firstLook: { at: new Date(), position: { digest: "new" } }, spec: { condition: "echo", everyMinutes: 5, kind: "script" } }, operationKey: "anew",
    });
    await finish("silent");
    expect(await state(schedule.id)).toMatchObject({ position: { digest: "new" }, status: "active" });
  });

  it("goes on after a start that failed", async () => {
    if (executionContext === "conversation") return;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const schedule = await create();
    const [check] = await due();
    const started = await checks.startRun(check!, decideScheduleCheck(check!.state, FOUND, new Date()), new Date());
    if (started.kind !== "isolated") throw new Error("a separate run was expected");
    await startClaimedAgentSchedule(async () => { throw new Error("deadlock detected"); }, started.job, new Date());

    expect(await state(schedule.id)).toMatchObject({ completed_runs: 0, position: { seen: [] }, retries: 1, status: "active" });
    expect((await look(FOUND, inMinutes(30))).start).toBe("isolated");
  });

  it("waits for a chat with an unanswered message only when it would run in it", async () => {
    await create();
    await message();
    expect((await look(FOUND)).start).toBe(executionContext === "isolated" ? "isolated" : "busy");
  });

  it("does not carry what was seen under a former condition into a new one", async () => {
    const schedule = await create();
    const spec = { condition: "subject:возврат", everyMinutes: 30, kind: "mail" as const };
    const [stale] = await due();
    await schedules.update(auth, schedule.id, { check: { firstLook: { at: new Date(), position: { seen: ["first look"] } }, spec }, operationKey: "narrow" });
    await checks.save(stale!, decideScheduleCheck(stale!.state, { kind: "quiet", position: { seen: ["stale"] } }, new Date()), new Date());
    expect((await checks.startRun(stale!, decideScheduleCheck(stale!.state, FOUND, new Date()), new Date())).kind).toBe("busy");

    expect(await state(schedule.id)).toMatchObject({ next_check_minutes: 30, position: { seen: ["first look"] }, runs: 0 });
  });

  it("goes on from where it was when only the pace changes", async () => {
    const schedule = await create();
    await look({ kind: "quiet", position: { seen: ["known"] } });
    const spec = { condition: "from:shop.example", everyMinutes: 60, kind: "mail" as const };
    await schedules.update(auth, schedule.id, { check: { firstLook: { at: new Date(), position: { seen: ["known", "just came"] } }, spec }, operationKey: "slower" });

    expect(await state(schedule.id)).toMatchObject({ next_check_minutes: 60, position: { seen: ["known"] }, quiet_checks: 1 });
  });

  it("looks after nothing the schedule itself could not run", async () => {
    await create();
    const refuse = async (change: string, undo: string) => {
      await database().query(change);
      expect(await due(), change).toEqual([]);
      await database().query(undo);
    };
    await refuse("UPDATE agent_schedules SET status = 'paused'", "UPDATE agent_schedules SET status = 'active'");
    await refuse("UPDATE agent_schedules SET completed_runs = 5", "UPDATE agent_schedules SET completed_runs = 0");
    await refuse("UPDATE agent_schedules SET skipped_until = now() + interval '1 hour', skipped_at = now()", "UPDATE agent_schedules SET skipped_until = NULL, skipped_at = NULL");
    expect(await due(inMinutes(20))).toHaveLength(1);
    await database().query("DELETE FROM family_memberships");
    expect(await due(inMinutes(60))).toEqual([]);
  });

  it("takes the check away and leaves the plain schedule", async () => {
    const schedule = await create();
    await expect(schedules.update(auth, schedule.id, { check: null, operationKey: "off" })).resolves.toMatchObject({ check: null });
    expect(await due(inMinutes(60))).toEqual([]);
  });

  it.each([[true, 1], [false, 1], [true, 2], [false, 2]])("keeps the day already set when it is run now (check: %s, asked %i times)", async (hasCheck, times) => {
    const firstRunAt = new Date(Date.now() + 6 * 60 * 60_000);
    const schedule = await create({ firstRunAt, recurrence: hasCheck ? { kind: "once" } : { interval: 1, kind: "daily" }, ...(hasCheck ? {} : { check: undefined }) });
    for (let n = 0; n < times; n += 1) await schedules.runNow(auth, schedule.id, `now-${n}`);
    if (hasCheck) await look({ kind: "quiet", position: { seen: [] } }, inMinutes(1));
    const [job] = await ownDayRuns(inMinutes(1));
    // The watch does not end with a run that was only asked for: its day is still ahead.
    expect(job!.ownDay).toMatchObject({ laterDayKept: true });
    await start(job!);
    await finish("silent");

    expect(await schedules.findById(auth, schedule.id)).toMatchObject({ completedRuns: 1, nextRunAt: firstRunAt.toISOString(), status: "active" });
  });

  it("brings the day back when the run asked for now did not take place", async () => {
    const firstRunAt = new Date(Date.now() + 6 * 60 * 60_000);
    const schedule = await create({ check: undefined, firstRunAt, recurrence: { interval: 1, kind: "daily" } });
    await schedules.runNow(auth, schedule.id, "now");
    await schedules.update(auth, schedule.id, { enabled: false, operationKey: "off" });
    await expect(schedules.update(auth, schedule.id, { enabled: true, operationKey: "on" })).resolves.toMatchObject({ nextRunAt: firstRunAt.toISOString() });

    // Turning on what is on already leaves the run that was asked for.
    await schedules.runNow(auth, schedule.id, "now-2");
    await schedules.update(auth, schedule.id, { enabled: true, operationKey: "on-2" });
    await expect(ownDayRuns(inMinutes(1))).resolves.toHaveLength(1);
    await database().query("DELETE FROM agent_schedule_runs");
    await database().query("UPDATE agent_schedules SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, requested_next_run_at = now() - interval '1 hour'");
    // Its start failed, and the day it stood in front of has passed: the next one comes, not that one once more.
    const resumed = await schedules.update(auth, schedule.id, { enabled: true, operationKey: "on-3" });
    expect(Date.parse(resumed.nextRunAt!)).toBeGreaterThan(Date.now());
    expect((await database().query("SELECT requested_next_run_at FROM agent_schedules")).rows).toEqual([{ requested_next_run_at: null }]);
    await database().query("UPDATE agent_schedules SET next_run_at = $1", [firstRunAt]);

    // Read for the day before the minute cycle came: that run passes, and the day after the skip stands.
    await schedules.runNow(auth, schedule.id, "again");
    await database().query("UPDATE agent_schedules SET skipped_until = now() + interval '1 hour', skipped_at = now()");
    await expect(ownDayRuns(inMinutes(1))).resolves.toEqual([]);
    expect((await database().query("SELECT next_run_at, requested_next_run_at FROM agent_schedules")).rows).toEqual([{ next_run_at: firstRunAt, requested_next_run_at: null }]);
  });
});
