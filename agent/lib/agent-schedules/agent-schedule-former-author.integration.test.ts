/**
 * Schedules of a person without access over PostgreSQL (#642).
 *
 * Constructs covered:
 * - The minute pass pauses them without an incident, and leaves everybody else's.
 * - A run cut because its author lost access ends without an incident and leaves its schedule paused.
 * - A shared scenario the owner starts again becomes the owner's and runs in their name; nobody else can take it, and
 *   a scenario whose author is still in the family stays the author's.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { agentScheduleDispatchRepository as dispatch } from "./agent-schedule-dispatch-repository.js";
import { admitScheduledAgentTurn } from "./agent-schedule-recovery.js";
import { agentScheduleRepository as schedules } from "./agent-schedule-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Нужна отдельная БД *_test");
}

const FIRST_RUN = new Date("2026-12-24T09:00:00Z");
const DUE = new Date("2026-12-24T09:00:30Z");
const LEASE = 60_000;
type Person = "masha" | "owner" | "petya";

(enabled ? describe : describe.skip)("schedules of a former author", () => {
  let familyId: string;
  let groupId: string;
  let users: Record<Person, string>;

  beforeEach(async () => {
    await database().query("TRUNCATE families, users, operational_incidents CASCADE");
    const one = async (sql: string, values: unknown[] = []) => (await database().query<{ id: string }>(sql, values)).rows[0]!.id;
    familyId = await one("INSERT INTO families (name) VALUES ('Семья') RETURNING id");
    const user = (telegramId: string, name: string) => one("INSERT INTO users (telegram_user_id, display_name) VALUES ($1, $2) RETURNING id", [telegramId, name]);
    users = { masha: await user("602", "Маша"), owner: await user("601", "Анна"), petya: await user("603", "Петя") };
    await database().query(
      "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'member')",
      [familyId, users.owner, users.masha, users.petya],
    );
    groupId = await one(
      "INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode) VALUES ($1, '-100600', 'Дом', 'family_private', 'all') RETURNING id", [familyId],
    );
  });
  afterAll(closeDatabase);

  const auth = (person: Person, chat: "group" | "private") => ({
    familyId, forumTopicId: null, messageThreadId: null, role: person === "owner" ? "owner" as const : "member" as const, userId: users[person],
    telegramUserId: { masha: "602", owner: "601", petya: "603" }[person],
    ...(chat === "group"
      ? { groupId, groupType: "family_private" as const, telegramChatId: "-100600", telegramChatType: "supergroup" as const }
      : { groupId: null, groupType: null, telegramChatId: { masha: "602", owner: "601", petya: "603" }[person], telegramChatType: "private" as const }),
  });

  async function create(person: Person, scope: "family" | "personal", title: string): Promise<string> {
    return (await schedules.create(auth(person, scope === "family" ? "group" : "private"), {
      executionContext: "isolated", firstRunAt: FIRST_RUN, operationKey: `create-${title}`, recurrence: { interval: 1, kind: "daily" },
      scenarioPrompt: "Собери сводку", scope, timezone: "UTC", title, userRequest: "Присылай сводку",
    })).id;
  }

  const loseAccess = async (person: Person) => { await database().query("DELETE FROM family_memberships WHERE user_id = $1", [users[person]]); };
  const claim = async (now = DUE) => await dispatch.claimDue({ leaseMilliseconds: LEASE, limit: 10, now });
  const incidents = async () => (await database().query("SELECT code FROM operational_incidents")).rows;
  const state = async (id: string) =>
    (await database().query<{ author_user_id: string; status: string }>("SELECT author_user_id, status::text FROM agent_schedules WHERE id = $1", [id])).rows[0];

  it("pauses them quietly when they come due and runs everybody else's", async () => {
    const mashas = await create("masha", "family", "Дайджест");
    const petyas = await create("petya", "family", "Погода");
    await loseAccess("masha");

    expect((await claim()).map((job) => job.id)).toEqual([petyas]);
    expect(await state(mashas)).toEqual({ author_user_id: users.masha, status: "paused" });
    expect(await incidents()).toEqual([]);
  });

  it("ends a run whose author lost access without an incident", async () => {
    const id = await create("masha", "personal", "Сводка");
    const [job] = await claim();
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: `former:${job!.runId}`, familyId, groupId: null, kind: "scheduled", now: DUE, scope: "personal",
      telegramForumTopicId: null, userId: users.masha,
    });
    await dispatch.markDispatchStarted(job!, { applicationSessionId: session.id });
    await admitScheduledAgentTurn({ agentSessionId: job!.runId, agentTurnId: "turn_0", applicationSessionId: session.id, runId: job!.runId });
    // The removal as the owner makes it: the schedule under way is asked to pause, then the membership goes.
    await database().query("UPDATE agent_schedules SET pause_requested = true WHERE id = $1", [id]);
    await loseAccess("masha");

    await dispatch.withdrawRun(session.id, job!.runId, DUE);

    expect(await state(id)).toMatchObject({ status: "paused" });
    expect((await database().query("SELECT status::text, error_code FROM agent_schedule_runs")).rows)
      .toEqual([{ error_code: "AGENT_SCHEDULE_ACCESS_REVOKED", status: "failed" }]);
    expect(await incidents()).toEqual([]);
  });

  it("leaves a one-time schedule cut on its run waiting paused, not failed", async () => {
    const { id } = await schedules.create(auth("masha", "private"), {
      executionContext: "isolated", firstRunAt: FIRST_RUN, operationKey: "once", recurrence: { kind: "once" },
      scenarioPrompt: "Собери меню", scope: "personal", timezone: "UTC", title: "Меню", userRequest: "Собери меню",
    });
    const [job] = await claim();
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: `once:${job!.runId}`, familyId, groupId: null, kind: "scheduled", now: DUE, scope: "personal",
      telegramForumTopicId: null, userId: users.masha,
    });
    await dispatch.markDispatchStarted(job!, { applicationSessionId: session.id });
    await admitScheduledAgentTurn({ agentSessionId: job!.runId, agentTurnId: "turn_0", applicationSessionId: session.id, runId: job!.runId });
    await database().query("UPDATE agent_schedules SET pause_requested = true WHERE id = $1", [id]);
    await loseAccess("masha");

    await dispatch.withdrawRun(session.id, job!.runId, DUE);

    expect((await database().query("SELECT status::text, last_error_code FROM agent_schedules")).rows).toEqual([{ last_error_code: null, status: "paused" }]);
    // The alert about failed runs reads this view: the owner's own decision is not one of them.
    expect((await database().query("SELECT status FROM monitoring_agent_schedule_runs")).rows).toEqual([]);
  });

  it("closes the session of a cut run of the family's group, so no deployment waits for it", async () => {
    await create("masha", "family", "Дайджест");
    const [job] = await claim();
    const prepare = async (kind: "canonical" | "scheduled", token: string) => await sessionRepository.prepareTurn({
      baseContinuationToken: token, familyId, groupId, kind, now: DUE, scope: "family", telegramForumTopicId: null, userId: null,
    });
    const run = await prepare("scheduled", `former:${job!.runId}`);
    const talk = await prepare("canonical", "-100600::");

    // Reported again after a crash, it finds nothing to close.
    for (const id of [run.id, run.id, talk.id]) await sessionRepository.retireCancelledSession(id);

    const sessions = await database().query("SELECT id, retired_at IS NOT NULL AS retired, task_state::text FROM conversation_sessions ORDER BY kind DESC");
    expect(sessions.rows).toEqual(expect.arrayContaining([
      { id: run.id, retired: true, task_state: "failed" }, { id: talk.id, retired: false, task_state: null },
    ]));
  });

  it("gives a shared scenario to the owner who starts it again, and to nobody else", async () => {
    const id = await create("masha", "family", "Дайджест");
    await loseAccess("masha");
    await claim();

    await expect(schedules.update(auth("petya", "group"), id, { enabled: true, operationKey: "petya" })).rejects.toThrow();
    expect(await state(id)).toEqual({ author_user_id: users.masha, status: "paused" });

    await schedules.update(auth("owner", "group"), id, { enabled: true, operationKey: "owner" });
    expect(await state(id)).toEqual({ author_user_id: users.owner, status: "active" });
    const audit = await database().query("SELECT actor_user_id, metadata FROM audit_events WHERE event_type = 'agent_schedule.adopted'");
    expect(audit.rows).toEqual([{ actor_user_id: users.owner, metadata: { formerAuthorUserId: users.masha } }]);
  });

  it("leaves a scenario with its author while they are in the family", async () => {
    const id = await create("petya", "family", "Погода");
    await schedules.update(auth("petya", "group"), id, { enabled: false, operationKey: "pause" });

    await schedules.update(auth("owner", "group"), id, { enabled: true, operationKey: "resume" });
    expect(await state(id)).toEqual({ author_user_id: users.petya, status: "active" });
  });
});
