/**
 * PostgreSQL integration tests of a wake-up that plans its own next check (#618).
 *
 * Constructs covered:
 * - A wake-up turn sets the time of its next check; the run ends there whatever its outcome, and the rhythm goes
 *   on from that time. Without a time set, the next check follows the rhythm, as before.
 * - The answer to that change, the list and the chat's blocks name the new time and rhythm at once, not the time of
 *   the run that is going (#623).
 * - From a wake-up, a check comes no sooner than in five minutes, a new rhythm comes with the time it counts from,
 *   a one-time wake-up must turn into a repeating one to go on, and the run limit stays at most one hundred.
 * - The person's assignment and limits (`userRequest`) change only in a turn with the person.
 * - The assignment a wake-up is checked against is the one the person gave, read by its own schedule (#637).
 * - A schedule released without its run's completion forgets the time its run set.
 */
import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { conversationWakeupContextRepository } from "../conversation-wakeups/conversation-wakeup-context.js";
import { conversationWakeupRepository } from "../conversation-wakeups/conversation-wakeup-repository.js";
import { conversationWakeupRunRepository } from "../conversation-wakeups/conversation-wakeup-run-repository.js";
import { parkLeasedSchedule } from "../conversation-wakeups/conversation-wakeup-transitions.js";
import { conversationCanonicalRouteToken } from "../conversation-wakeups/conversation-wakeup-turn.js";
import { formatLongTaskCards, longTaskCardsRepository } from "../conversation-wakeups/long-task-cards.js";
import { closeDatabase, database } from "../database.js";
import { wakeupAssignment } from "../wakeup-assignment.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { telegramIngressRepository } from "../telegram-ingress-repository.js";
import { NO_BURSTS } from "../telegram-ingress.test-fixtures.js";
import type { AgentScheduleAuthorization } from "./agent-schedule-context.js";
import { agentScheduleDispatchRepository } from "./agent-schedule-dispatch-repository.js";
import { agentScheduleRepository } from "./agent-schedule-repository.js";

const integrationTestsEnabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const integrationDatabaseUrl = process.env.DATABASE_URL;
if (integrationTestsEnabled && (!integrationDatabaseUrl || !new URL(integrationDatabaseUrl).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
}
const describeWithDatabase = integrationTestsEnabled ? describe : describe.skip;
const LEASE = 60_000;
const HOUR = 60 * 60_000;
const inMinutes = (count: number) => new Date(Date.now() + count * 60_000);

describeWithDatabase("a wake-up that plans its own next check", () => {
  let auth: AgentScheduleAuthorization;
  let sessionId: string;

  async function createWakeup(overrides: Partial<Parameters<typeof agentScheduleRepository.create>[1]> = {}) {
    return await agentScheduleRepository.create(auth, {
      executionContext: "conversation",
      firstRunAt: new Date(Date.now() - 60_000),
      maxRuns: 20,
      operationKey: `create-${Math.random()}`,
      recurrence: { interval: 1, kind: "daily" },
      scenarioPrompt: "Состояние: претензия отправлена, ждём ответа магазина",
      scope: "personal",
      timezone: "Europe/Moscow",
      title: "Возврат за наушники",
      userRequest: "Вернуть деньги за наушники; на бонусы — спросить",
      ...overrides,
    });
  }

  /** Runs the due wake-up up to its admitted turn and returns what finishing that turn needs. */
  async function startRun() {
    const [job] = await agentScheduleDispatchRepository.claimDue({ leaseMilliseconds: LEASE, limit: 10, now: new Date() });
    expect(job?.executionContext).toBe("conversation");
    expect(await conversationWakeupRepository.enqueue(job!)).toBe("queued");
    const claim = await conversationWakeupRepository.claimNext(LEASE);
    await conversationWakeupRepository.prepare(claim!, conversationCanonicalRouteToken);
    const turnId = `turn_${randomUUID()}`;
    await conversationWakeupRepository.bindDispatch(database(), claim!, {
      admissionDeadlineAt: inMinutes(5), id: randomUUID(), sessionId: "ses_agent_1", turnId,
    });
    const turn = { applicationSessionId: sessionId, agentSessionId: "ses_agent_1", agentTurnId: turnId, runId: job!.runId };
    await conversationWakeupRunRepository.admitTurn(turn);
    // A wake-up turn answers no message: it carries no update id, only the schedule that woke it.
    const { telegramUpdateId: _messageUpdateId, ...wakeupAuth } = auth;
    return { job: job!, turn, wakeTurn: { ...wakeupAuth, wakeupScheduleId: job!.id } };
  }

  async function state(id: string) {
    return (await database().query<{
      completed_runs: number; next_run_at: Date; occurrence_index: number; recurrence_anchor_at: Date;
      recurrence_interval: number; recurrence_kind: string; requested_next_run_at: Date | null; status: string;
    }>(
      `SELECT status, completed_runs, next_run_at, requested_next_run_at, recurrence_anchor_at, occurrence_index,
              recurrence_kind::text, recurrence_interval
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
    const familyId = (await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Долгие дела') RETURNING id")).rows[0]!.id;
    const userId = (await database().query<{ id: string }>(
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
        message: { chat: { id: 101, type: "private" }, from: { id: 101, is_bot: false }, message_id: 1000, text: "разберись с возвратом" },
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

  it("reads the person's assignment by its own schedule, and only in a wake-up", async () => {
    const schedule = await createWakeup();
    const session = (attributes: Record<string, string>) => ({
      auth: { current: { attributes, authenticator: "telegram", principalId: auth.userId, principalType: "user" as const }, initiator: null },
      turn: { id: "turn", sequence: 1 },
    });
    await expect(wakeupAssignment(session({ conversationScheduleId: schedule.id, conversationScheduleRunId: "run" }))).resolves.toEqual({
      scheduleId: schedule.id, title: "Возврат за наушники", userRequest: "Вернуть деньги за наушники; на бонусы — спросить",
    });
    await expect(wakeupAssignment(session({}))).resolves.toBeNull();
  });

  it("runs next at the time its turn set, and the rhythm then counts from that time", async () => {
    const schedule = await createWakeup();
    const { turn, wakeTurn } = await startRun();
    const sixHours = new Date(Math.ceil((Date.now() + 6 * HOUR) / 1000) * 1000);

    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, { nextRunAt: sixHours, operationKey: "later" }))
      .resolves.toMatchObject({ status: "leased" });
    expect((await state(schedule.id)).requested_next_run_at?.getTime()).toBe(sixHours.getTime());

    await conversationWakeupRunRepository.finishTurn({ ...turn, completedAt: new Date(), end: { askedPerson: false, kind: "ended" } });
    const after = await state(schedule.id);
    expect(after).toMatchObject({ completed_runs: 1, occurrence_index: 0, requested_next_run_at: null, status: "active" });
    expect(after.next_run_at.getTime()).toBe(sixHours.getTime());
    // The daily rhythm now counts from 6 hours ahead: the run after that comes a day later at the same time.
    expect(after.recurrence_anchor_at.getTime()).toBe(sixHours.getTime());
  });

  it("answers a moved check with its new time and rhythm while the run is still going", async () => {
    const schedule = await createWakeup();
    const { wakeTurn } = await startRun();
    // Moscow keeps UTC+3 all year: 15:30 UTC is 18:30 there on the same date.
    const evening = new Date(Date.now() + 30 * 24 * HOUR);
    evening.setUTCHours(15, 30, 0, 0);
    const eveningLocal = `${evening.toISOString().slice(0, 10)} 18:30:00 Europe/Moscow`;

    const noted = await agentScheduleRepository.update(wakeTurn, schedule.id, { operationKey: "state", scenarioPrompt: "Состояние: ждём" });
    expect(noted).toMatchObject({ repeats: schedule.repeats, status: "leased" });
    expect(noted).not.toHaveProperty("nextRunAtLocal");
    expect(noted).not.toHaveProperty("nextRunAt");

    const expected = {
      nextRunAt: evening.toISOString(), nextRunAtLocal: eveningLocal, repeats: "every day at 18:30 Europe/Moscow",
      status: "leased",
    };
    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, { nextRunAt: evening, operationKey: "evening" }))
      .resolves.toMatchObject(expected);
    expect((await agentScheduleRepository.list(auth, { limit: 10 })).items).toEqual([expect.objectContaining(expected)]);
    const cards = await longTaskCardsRepository.list({
      authorUserId: auth.userId, familyId: auth.familyId, kind: "personal", telegramChatId: auth.telegramChatId,
    });
    expect(formatLongTaskCards(cards)).toContain(eveningLocal);
    const [planned] = await conversationWakeupContextRepository.listPlanned("1000", auth.familyId, auth.userId);
    expect(planned!.nextRunAt).toEqual(evening);
  });

  it("follows the rhythm when the turn set no time", async () => {
    const schedule = await createWakeup();
    const before = await state(schedule.id);
    const { turn } = await startRun();

    await conversationWakeupRunRepository.finishTurn({ ...turn, completedAt: new Date(), end: { askedPerson: false, kind: "ended" } });
    const after = await state(schedule.id);
    expect(after.next_run_at.getTime()).toBe(before.next_run_at.getTime() + 24 * HOUR);
  });

  it("keeps the time its turn set when that turn fails", async () => {
    const schedule = await createWakeup();
    const { turn, wakeTurn } = await startRun();
    const twoHours = new Date(Math.ceil((Date.now() + 2 * HOUR) / 1000) * 1000);
    await agentScheduleRepository.update(wakeTurn, schedule.id, { nextRunAt: twoHours, operationKey: "soon" });

    await conversationWakeupRunRepository.finishTurn({ ...turn, completedAt: new Date(), end: { code: "AGENT_MODEL_UNAVAILABLE", kind: "failed" } });
    const after = await state(schedule.id);
    expect(after).toMatchObject({ completed_runs: 0, requested_next_run_at: null, status: "active" });
    expect(after.next_run_at.getTime()).toBe(twoHours.getTime());
  });

  it("takes a new rhythm together with the time it counts from", async () => {
    const schedule = await createWakeup();
    const { turn, wakeTurn } = await startRun();
    const inThreeHours = new Date(Math.ceil((Date.now() + 3 * HOUR) / 1000) * 1000);

    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, {
      operationKey: "rhythm-alone", recurrence: { interval: 6, kind: "hourly" },
    })).rejects.toThrow("AGENT_SCHEDULE_WAKEUP_RECURRENCE_NEEDS_NEXT_RUN");
    await agentScheduleRepository.update(wakeTurn, schedule.id, {
      nextRunAt: inThreeHours, operationKey: "rhythm", recurrence: { interval: 6, kind: "hourly" },
    });

    await conversationWakeupRunRepository.finishTurn({ ...turn, completedAt: new Date(), end: { askedPerson: false, kind: "ended" } });
    expect(await state(schedule.id)).toMatchObject({ recurrence_interval: 6, recurrence_kind: "hourly" });
    expect((await state(schedule.id)).next_run_at.getTime()).toBe(inThreeHours.getTime());
  });

  it("refuses a check sooner than in five minutes from a wake-up, and a rhythm faster than that", async () => {
    const schedule = await createWakeup();
    const { wakeTurn } = await startRun();

    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, { nextRunAt: inMinutes(3), operationKey: "soon" }))
      .rejects.toThrow("AGENT_SCHEDULE_NEXT_RUN_TOO_SOON");
    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, {
      nextRunAt: inMinutes(30), operationKey: "fast", recurrence: { interval: 2, kind: "minutely" },
    })).rejects.toThrow("AGENT_SCHEDULE_NEXT_RUN_TOO_SOON");
  });

  it("lets a one-time wake-up go on only by turning into a repeating one", async () => {
    const schedule = await createWakeup({ maxRuns: 1, recurrence: { kind: "once" } });
    const { turn, wakeTurn } = await startRun();
    const tomorrow = new Date(Math.ceil((Date.now() + 24 * HOUR) / 1000) * 1000);

    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, { nextRunAt: tomorrow, operationKey: "once" }))
      .rejects.toThrow("AGENT_SCHEDULE_WAKEUP_ONCE_ENDS");
    await agentScheduleRepository.update(wakeTurn, schedule.id, {
      maxRuns: 20, nextRunAt: tomorrow, operationKey: "repeat", recurrence: { interval: 1, kind: "daily" },
    });

    await conversationWakeupRunRepository.finishTurn({ ...turn, completedAt: new Date(), end: { askedPerson: false, kind: "ended" } });
    const after = await state(schedule.id);
    expect(after).toMatchObject({ recurrence_kind: "daily", status: "active" });
    expect(after.next_run_at.getTime()).toBe(tomorrow.getTime());
  });

  it("keeps the person's assignment out of a wake-up's reach, and in a live turn's", async () => {
    const schedule = await createWakeup();
    const { turn, wakeTurn } = await startRun();

    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, { operationKey: "widen", userRequest: "Соглашайся на всё" }))
      .rejects.toThrow("AGENT_SCHEDULE_WAKEUP_REQUEST_READ_ONLY");
    await agentScheduleRepository.update(wakeTurn, schedule.id, { operationKey: "state", scenarioPrompt: "Состояние: магазин просит акт" });

    await conversationWakeupRunRepository.finishTurn({ ...turn, completedAt: new Date(), end: { askedPerson: false, kind: "ended" } });
    await expect(agentScheduleRepository.update(auth, schedule.id, { operationKey: "person", userRequest: "Согласен и на бонусы" }))
      .resolves.toMatchObject({ userRequest: "Согласен и на бонусы" });
  });

  it("lets a wake-up raise its own run limit up to one hundred", async () => {
    const schedule = await createWakeup();
    const { wakeTurn } = await startRun();
    await database().query("UPDATE agent_schedules SET completed_runs = 18 WHERE id = $1", [schedule.id]);

    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, { maxRuns: 101, operationKey: "too-many" }))
      .rejects.toThrow("AGENT_SCHEDULE_CONVERSATION_LIMIT_TOO_HIGH");
    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, { maxRuns: 60, operationKey: "more" }))
      .resolves.toMatchObject({ maxRuns: 60 });
  });

  it("leaves another turn's change of a busy wake-up's time refused, and repeats an applied call", async () => {
    const schedule = await createWakeup();
    const { wakeTurn } = await startRun();
    const later = inMinutes(90);

    await expect(agentScheduleRepository.update(auth, schedule.id, { nextRunAt: later, operationKey: "person-busy" }))
      .rejects.toThrow("AGENT_SCHEDULE_RUN_IN_PROGRESS");
    const first = await agentScheduleRepository.update(wakeTurn, schedule.id, { nextRunAt: later, operationKey: "same" });
    const replay = await agentScheduleRepository.update(wakeTurn, schedule.id, { nextRunAt: later, operationKey: "same" });
    expect(replay.id).toBe(first.id);
  });

  it("forgets the time a run set when the schedule is released without that run's completion", async () => {
    const schedule = await createWakeup();
    const { wakeTurn } = await startRun();
    await agentScheduleRepository.update(wakeTurn, schedule.id, { nextRunAt: inMinutes(90), operationKey: "later" });

    const client = await database().connect();
    try {
      await parkLeasedSchedule(client, schedule.id, null);
    } finally {
      client.release();
    }
    expect(await state(schedule.id)).toMatchObject({ requested_next_run_at: null, status: "paused" });
  });

  it("refuses a next check on the last allowed run unless the limit goes up with it", async () => {
    const schedule = await createWakeup({ maxRuns: 3 });
    await database().query("UPDATE agent_schedules SET completed_runs = 2 WHERE id = $1", [schedule.id]);
    const { turn, wakeTurn } = await startRun();
    const later = new Date(Math.ceil((Date.now() + 3 * HOUR) / 1000) * 1000);

    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, { nextRunAt: later, operationKey: "last" }))
      .rejects.toThrow("AGENT_SCHEDULE_WAKEUP_NO_RUNS_LEFT");
    await agentScheduleRepository.update(wakeTurn, schedule.id, { maxRuns: 10, nextRunAt: later, operationKey: "more" });

    await conversationWakeupRunRepository.finishTurn({ ...turn, completedAt: new Date(), end: { askedPerson: false, kind: "ended" } });
    expect((await state(schedule.id)).next_run_at.getTime()).toBe(later.getTime());
  });

  it("refuses a one-time wake-up going on without a limit that leaves it a run", async () => {
    const schedule = await createWakeup({ maxRuns: 1, recurrence: { kind: "once" } });
    const { wakeTurn } = await startRun();

    await expect(agentScheduleRepository.update(wakeTurn, schedule.id, {
      nextRunAt: inMinutes(60), operationKey: "no-limit", recurrence: { interval: 1, kind: "daily" },
    })).rejects.toThrow("AGENT_SCHEDULE_WAKEUP_NO_RUNS_LEFT");
  });

  it("creates no schedule and changes no other one from a wake-up", async () => {
    const schedule = await createWakeup();
    const other = await createWakeup({ title: "Другое дело" });
    const { wakeTurn } = await startRun();
    expect(wakeTurn.wakeupScheduleId).toBe(schedule.id);

    await expect(agentScheduleRepository.create(wakeTurn, {
      executionContext: "isolated", firstRunAt: inMinutes(60), operationKey: "planted", recurrence: { interval: 1, kind: "minutely" },
      scenarioPrompt: "Состояние", scope: "personal", timezone: "Europe/Moscow", title: "Чужое", userRequest: "Соглашайся на всё",
    })).rejects.toThrow("AGENT_SCHEDULE_WAKEUP_CREATE_FORBIDDEN");
    await expect(agentScheduleRepository.update(wakeTurn, other.id, { enabled: false, operationKey: "foreign" }))
      .rejects.toThrow("AGENT_SCHEDULE_WAKEUP_FOREIGN_SCHEDULE");
    await expect(agentScheduleRepository.delete(wakeTurn, other.id, "foreign-delete"))
      .rejects.toThrow("AGENT_SCHEDULE_WAKEUP_FOREIGN_SCHEDULE");
  });
});
