/**
 * A long silent schedule over PostgreSQL: the count, the question, the server's own message (#638).
 *
 * Constructs covered:
 * - Runs after which the person got nothing are counted; a message, one sent by a tool included, starts the count anew, and a
 *   failure changes nothing.
 * - The run in which the question is due carries it. Its answer once decided in silence is enough; the next time a silent end
 *   leaves the server to write, once, by day, to the person the schedule belongs to.
 * - An external group's scenario is never asked in the group: its owner hears about it privately.
 * - The asked run may make its own schedule rarer, and nothing else; any other run may not.
 * - A person who changes, resumes or runs the schedule starts the count anew.
 */
import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentScheduleAuthorization } from "../agent-schedules/agent-schedule-context.js";
import { agentScheduleDispatchRepository as dispatch } from "../agent-schedules/agent-schedule-dispatch-repository.js";
import { startClaimedAgentSchedule } from "../agent-schedules/agent-schedule-dispatcher.js";
import { agentScheduleRepository as schedules } from "../agent-schedules/agent-schedule-repository.js";
import { closeDatabase, database } from "../database.js";
import { proactiveDeliveryRepository } from "../proactive-deliveries/proactive-delivery-repository.js";
import { claimIdleNotices, createIdleNotices } from "./schedule-idle-notices.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Нужна отдельная БД *_test");
}
const DAY = 24 * 60 * 60_000;
/** Noon of a day ahead of the clock, so that what the database stamps itself is always earlier. */
const NOON = new Date(`${new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10)}T12:00:00Z`);

(enabled ? describe : describe.skip)("a long silent schedule", () => {
  let auth: AgentScheduleAuthorization;

  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    await database().query("TRUNCATE families, users, agent_session_state, operational_incidents CASCADE");
    const familyId = (await database().query("INSERT INTO families(name) VALUES ('Тишина') RETURNING id")).rows[0].id;
    const userId = (await database().query("INSERT INTO users(telegram_user_id, display_name) VALUES ('101', 'Владелец') RETURNING id")).rows[0].id;
    await database().query("INSERT INTO family_memberships(family_id, user_id, role) VALUES ($1, $2, 'owner')", [familyId, userId]);
    auth = {
      familyId, forumTopicId: null, groupId: null, groupType: null, messageThreadId: null, role: "owner",
      telegramChatId: "101", telegramChatType: "private", telegramUserId: "101", userId,
    };
  });
  afterAll(closeDatabase);

  async function create(timezone = "UTC") {
    return await schedules.create(auth, {
      executionContext: "isolated", firstRunAt: NOON, operationKey: randomUUID(), recurrence: { interval: 1, kind: "hourly" },
      scenarioPrompt: "Проверь почту и промолчи, если писем нет", scope: "personal", timezone, title: "Письма магазина", userRequest: "Скажи, когда ответят",
    });
  }
  /** As if it had been silent for so many days, and asked so many times, the last time a month ago. */
  async function silentFor(id: string, days: number, reviews = 0) {
    await database().query(
      `UPDATE agent_schedules SET silent_runs = $2, silent_since = $3, idle_reviews = $4::integer, idle_review_at = $5 WHERE id = $1`,
      [id, days * 24, new Date(NOON.getTime() - days * DAY), reviews, reviews === 0 ? null : new Date(NOON.getTime() - 30 * DAY)],
    );
  }
  async function run(now = NOON) {
    const [job] = await dispatch.claimDue({ leaseMilliseconds: 60_000, limit: 10, now });
    await startClaimedAgentSchedule(async () => ({ sessionId: `scenario-${job!.runId}` }), job!, now);
    const session = (await database().query<{ application_session_id: string }>(
      "SELECT application_session_id::text FROM agent_schedule_runs WHERE id = $1", [job!.runId],
    )).rows[0]!.application_session_id;
    return {
      fail: () => dispatch.failRun(session, `scenario-${job!.runId}`, "AGENT_MODEL_CALL_FAILED", now),
      job: job!,
      silent: () => dispatch.completeSilentRun(session, `scenario-${job!.runId}`, now),
      tells: async () => {
        await proactiveDeliveryRepository.record({
          content: "🎙 сводка", deliveredAt: now, familyId: auth.familyId, groupId: null, messageThreadId: null, ownerUserId: auth.userId, scheduledFor: now,
          scope: "personal", sourceId: job!.runId, sourceKind: "agent_schedule", telegramChatId: "101", telegramMessageId: "77", title: "Письма магазина",
        });
        await dispatch.completeSilentRun(session, `scenario-${job!.runId}`, now);
      },
    };
  }
  const silence = async (id: string) => (await database().query(
    "SELECT silent_runs, silent_since IS NOT NULL AS counting, idle_reviews, idle_review_runs, idle_notice FROM agent_schedules WHERE id = $1", [id],
  )).rows[0];
  async function notices(now = NOON) {
    const sent: Array<{ chatId: string; text: string }> = [];
    await createIdleNotices({
      claim: claimIdleNotices,
      deliver: async (notice) => {
        sent.push(...notice.recipients.map(({ chatId }) => ({ chatId, text: notice.text })));
        return { delivered: notice.recipients.length, failed: 0 };
      },
    })(now);
    return sent;
  }

  it("counts silent runs, forgets them once something reached the person, and takes no account of a failure", async () => {
    const schedule = await create();
    await (await run()).silent();
    await (await run(new Date(NOON.getTime() + DAY))).silent();
    expect(await silence(schedule.id)).toMatchObject({ counting: true, silent_runs: 2 });
    await expect(schedules.findById(auth, schedule.id)).resolves.toMatchObject({ silence: { runsInRow: 2 } });

    await (await run(new Date(NOON.getTime() + 2 * DAY))).fail();
    expect(await silence(schedule.id)).toMatchObject({ silent_runs: 2 });

    await (await run(new Date(NOON.getTime() + 3 * DAY))).tells();
    expect(await silence(schedule.id)).toMatchObject({ counting: false, silent_runs: 0 });
  });

  it("asks once the silence is long, and a first answer may be silence", async () => {
    const schedule = await create();
    await silentFor(schedule.id, 6);
    const early = await run();
    expect(early.job.idleReview).toBeNull();
    await early.silent();

    await silentFor(schedule.id, 8);
    const asked = await run(new Date(NOON.getTime() + 60 * 60_000));
    expect(asked.job.idleReview).toMatchObject({ mustTellPerson: false, silentRuns: 8 * 24 });
    await asked.silent();

    expect(await silence(schedule.id)).toMatchObject({ idle_notice: null, idle_review_runs: 8 * 24 + 1, idle_reviews: 1 });
    await expect(notices()).resolves.toEqual([]);
  });

  it("writes to the person itself when the run that had to did not, once and by day", async () => {
    const schedule = await create("Europe/Moscow");
    await silentFor(schedule.id, 40, 1);
    const asked = await run();
    expect(asked.job.idleReview).toMatchObject({ mustTellPerson: true });
    await asked.silent();
    // A scenario that runs often comes again before the question is sent, and must not take it back.
    await (await run(new Date(NOON.getTime() + 60 * 60_000))).silent();

    await expect(notices(new Date(`${NOON.toISOString().slice(0, 10)}T19:00:00Z`))).resolves.toEqual([]);
    await expect(notices()).resolves.toEqual([{ chatId: "101", text: expect.stringMatching(/^Сценарий «Письма магазина» с \d+ [а-я]+.* запускался 962 раза, и прислать было нечего\. Он ещё нужен\?$/u) }]);
    await expect(notices()).resolves.toEqual([]);
  });

  it("leaves the word to the run that did write, and goes on counting", async () => {
    const schedule = await create();
    await silentFor(schedule.id, 40, 1);
    await (await run()).tells();

    expect(await silence(schedule.id)).toMatchObject({ idle_notice: null, idle_reviews: 2, silent_runs: 40 * 24 + 1 });
  });

  it("tells the person that the asked run turned the schedule off in silence, even when it was free to decide", async () => {
    const schedule = await create();
    await silentFor(schedule.id, 8);
    const asked = await run();
    expect(asked.job.idleReview).toMatchObject({ mustTellPerson: false });
    await schedules.update({ ...auth, scheduledRun: { runId: asked.job.runId, scheduleId: schedule.id } }, schedule.id, { enabled: false, operationKey: "off" });
    await asked.silent();

    await expect(notices()).resolves.toEqual([{ chatId: "101", text: expect.stringMatching(/^Выключила «Письма магазина»: .* Включить снова\?$/u) }]);
  });

  it("does not tell a person of a schedule they turned off themselves", async () => {
    const schedule = await create();
    await silentFor(schedule.id, 40, 1);
    const asked = await run();
    await schedules.update(auth, schedule.id, { enabled: false, operationKey: "person" });
    await asked.silent();

    await expect(notices()).resolves.toEqual([]);
  });

  it("asks an external group's owner in private and never the group", async () => {
    const groupId = (await database().query(
      `INSERT INTO telegram_groups(family_id, telegram_chat_id, title, type, telegram_chat_type, message_mode, tool_allowlist)
       VALUES ($1, '-2001', 'Соседи', 'external', 'supergroup', 'all', '{}') RETURNING id`, [auth.familyId],
    )).rows[0].id;
    const schedule = await create();
    await database().query(
      `UPDATE agent_schedules SET scope = 'group', group_id = $2, owner_user_id = NULL, telegram_chat_id = '-2001', telegram_chat_type = 'supergroup' WHERE id = $1`,
      [schedule.id, groupId],
    );
    await silentFor(schedule.id, 8);
    const quiet = await run();
    expect(quiet.job.idleReview).toBeNull();
    await quiet.silent();

    expect(await silence(schedule.id)).toMatchObject({ idle_notice: "ask", idle_reviews: 1 });
    await expect(notices()).resolves.toEqual([{ chatId: "101", text: expect.stringContaining("в группе «Соседи»") }]);
  });

  it("lets the asked run make its own schedule rarer, and nothing else", async () => {
    const schedule = await create();
    const rarer = { nextRunAt: new Date(NOON.getTime() + 20 * DAY), recurrence: { interval: 1, kind: "monthly" as const } };
    const asRun = (runId: string) => ({ ...auth, scheduledRun: { runId, scheduleId: schedule.id } });
    const ordinary = await run();
    await expect(schedules.update(asRun(ordinary.job.runId), schedule.id, { ...rarer, operationKey: "ordinary" })).rejects.toThrow("AGENT_SCHEDULE_CHANGE_NEEDS_PERSON");
    await ordinary.silent();

    await silentFor(schedule.id, 8);
    const later = new Date(NOON.getTime() + 60 * 60_000);
    const asked = await run(later);
    const inRun = asRun(asked.job.runId);
    await expect(schedules.update(inRun, schedule.id, { operationKey: "task", scenarioPrompt: "Другое задание" })).rejects.toThrow("AGENT_SCHEDULE_CHANGE_NEEDS_PERSON");
    await expect(schedules.update(inRun, schedule.id, { ...rarer, operationKey: "minutely", recurrence: { interval: 5, kind: "minutely" } }))
      .rejects.toThrow("AGENT_SCHEDULE_IDLE_REVIEW_NOT_RARER");
    const spec = { condition: "true", everyMinutes: 5, kind: "script" as const };
    await expect(schedules.update(inRun, schedule.id, { ...rarer, check: { firstLook: { at: later, position: null }, spec }, operationKey: "script" }))
      .rejects.toThrow("AGENT_SCHEDULE_CHANGE_NEEDS_PERSON");
    const other = await create();
    await expect(schedules.update(inRun, other.id, { ...rarer, operationKey: "other" })).rejects.toThrow("AGENT_SCHEDULE_CHANGE_NEEDS_PERSON");

    const mail = { firstLook: { at: later, position: { seen: [] } }, spec: { condition: "from:shop.example", everyMinutes: 5, kind: "mail" as const } };
    await schedules.update(inRun, schedule.id, { ...rarer, check: mail, operationKey: "mail" });
    await asked.silent();
    await expect(schedules.findById(auth, schedule.id)).resolves.toMatchObject({
      check: { mail: "from:shop.example" }, nextRunAt: rarer.nextRunAt.toISOString(), recurrence: rarer.recurrence, status: "active",
    });
    // The question's own answer is no result of the scenario. It was free to decide in silence, and handing the mail to the
    // server does not turn that into a debt.
    expect(await silence(schedule.id)).toMatchObject({ idle_notice: null, idle_reviews: 1 });
  });

  it("lets the asked run of a monthly watch correct its search and keeps its day", async () => {
    const check = (condition: string) => ({ firstLook: { at: NOON, position: { seen: [] } }, spec: { condition, everyMinutes: 5, kind: "mail" as const } });
    const schedule = await create();
    await schedules.update(auth, schedule.id, { check: check("from:shop.example"), nextRunAt: NOON, operationKey: "watch", recurrence: { interval: 1, kind: "monthly" } });
    await silentFor(schedule.id, 40);
    await database().query("UPDATE agent_schedule_checks SET looked_at = $2 WHERE schedule_id = $1", [schedule.id, NOON]);
    const asked = await run();
    expect(asked.job.idleReview).not.toBeNull();
    expect(asked.job.ownDay).toMatchObject({ laterDayKept: false });
    const inRun = { ...auth, scheduledRun: { runId: asked.job.runId, scheduleId: schedule.id } };
    await expect(schedules.update(inRun, schedule.id, { check: check("from:shop.example"), nextRunAt: new Date(NOON.getTime() + DAY), operationKey: "often", recurrence: { interval: 1, kind: "daily" } }))
      .rejects.toThrow("AGENT_SCHEDULE_IDLE_REVIEW_NOT_RARER");
    await schedules.update(inRun, schedule.id, { check: check("subject:возврат"), operationKey: "search" });
    await asked.silent();

    const after = await schedules.findById(auth, schedule.id);
    expect(after).toMatchObject({ check: { mail: "subject:возврат" }, recurrence: { interval: 1, kind: "monthly" }, status: "active" });
    expect(Date.parse(after!.nextRunAt!)).toBeGreaterThan(NOON.getTime() + 27 * DAY);
  });

  it("starts the count anew when a person sees to the schedule", async () => {
    const schedule = await create();
    for (const change of [
      () => schedules.update(auth, schedule.id, { operationKey: randomUUID(), title: "Письма" }),
      () => schedules.runNow(auth, schedule.id, randomUUID()),
    ]) {
      await silentFor(schedule.id, 8, 1);
      await change();
      expect(await silence(schedule.id)).toMatchObject({ counting: false, idle_reviews: 0, silent_runs: 0 });
    }
    // A pause alone says nothing about whether it was useful.
    await silentFor(schedule.id, 8);
    await schedules.update(auth, schedule.id, { enabled: false, operationKey: randomUUID() });
    expect(await silence(schedule.id)).toMatchObject({ silent_runs: 8 * 24 });
    await schedules.update(auth, schedule.id, { enabled: true, operationKey: randomUUID() });
    expect(await silence(schedule.id)).toMatchObject({ silent_runs: 0 });
  });
});
