/**
 * Removing a family member over PostgreSQL (#642). Only Telegram, the sandbox runner and the proxy's file are doubled.
 *
 * Constructs covered:
 * - The removal closes access, passes shared reminders to the owner, pauses what ran for the person, stops their
 *   background task and the sandboxes, and removes them from the family's group.
 * - Nothing of another member's changes, and the dispatchers raise no incident about the owner's decision.
 * - A confirmation that waited for the person in the family's group ends, and its card loses the buttons.
 * - A reminder that calls the person by name stays theirs; shared ones that quiet hours now hold back or that never got a
 *   time are named to the owner. A reminder the owner resumes becomes the owner's.
 * - A repeat finishes what follows the removal and moves nothing again; until then the list shows it as unfinished.
 * - The owner, a stranger, a wrong name and a caller who is no longer the owner are refused before any change.
 * - The person comes back by an ordinary invitation to what they had; a guest link does not take them.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const callTelegramApi = vi.hoisted(() => vi.fn());
const stopSandboxThreads = vi.hoisted(() => vi.fn());
const publish = vi.hoisted(() => vi.fn());

vi.mock("../../runtime/telegram/api.js", async (original) => ({ ...await original<object>(), callTelegramApi }));
vi.mock("../telegram-group-policy-repository.js", async (original) => ({ ...await original<object>(), stopSandboxThreads }));
vi.mock("../api-keys/api-key-projection.js", async (original) => ({ ...await original<object>(), apiKeyPublisher: { publish } }));

import { createSessionHistory } from "../../runtime/history/history-repository.js";
import { newSessionId } from "../../runtime/ids.js";
import { startMessageTurn } from "../../runtime/turn/turn.integration-fixtures.js";
import { agentScheduleDispatchRepository } from "../agent-schedules/agent-schedule-dispatch-repository.js";
import { agentScheduleRepository } from "../agent-schedules/agent-schedule-repository.js";
import { backgroundTaskRepository } from "../background-tasks/background-task-repository.js";
import { createTestTask } from "../background-tasks/background-task.integration-fixtures.js";
import { closeDatabase, database } from "../database.js";
import { familyRepository } from "../family-repository.js";
import { reminderDispatchRepository } from "../reminders/reminder-dispatch-repository.js";
import { reminderRepository } from "../reminders/reminder-repository.js";
import { registerRunningTurns } from "../running-turns.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { telegramHitlApprovalRepository } from "../telegram-hitl/approval-repository.js";
import { telegramRepository } from "../telegram-repository.js";
import { accessWasClosed, isFormerMember } from "./former-members.js";
import { findMemberApprovalSubject, memberRemovalPrompt } from "./member-removal-card.js";
import { removeFamilyMember } from "./member-removal.js";
import { memberRepository } from "./member-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

const OWNER = "5001";
const MASHA = "5002";
const PETYA = "5003";
const FAMILY_CHAT = "-1005000";
const BOT_ID = 42;
const LATER = new Date("2099-01-01T09:00:00.000Z");

interface Family { familyId: string; groupId: string; masha: string; owner: string; petya: string }

async function one(sql: string, values: readonly unknown[] = []): Promise<string> {
  return (await database().query<{ id: string }>(sql, [...values])).rows[0]!.id;
}

async function createFamily(): Promise<Family> {
  const familyId = await one("INSERT INTO families (name) VALUES ('Семья') RETURNING id");
  const [owner, masha, petya] = await Promise.all([[OWNER, "Анна"], [MASHA, "Маша"], [PETYA, "Петя"]].map(([telegramId, name]) =>
    one("INSERT INTO users (telegram_user_id, display_name) VALUES ($1, $2) RETURNING id", [telegramId, name])));
  await database().query(
    "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'member')",
    [familyId, owner, masha, petya],
  );
  const groupId = await one(
    `INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode)
     VALUES ($1, $2, 'Дом', 'family_private', 'all') RETURNING id`,
    [familyId, FAMILY_CHAT],
  );
  return { familyId, groupId, masha: masha!, owner: owner!, petya: petya! };
}

function authOf(family: Family, person: "masha" | "owner" | "petya", chat: "group" | "private") {
  const telegramUserId = { masha: MASHA, owner: OWNER, petya: PETYA }[person];
  return {
    familyId: family.familyId, forumTopicId: null, messageThreadId: null, role: person === "owner" ? "owner" as const : "member" as const,
    telegramUserId, userId: family[person],
    ...(chat === "private"
      ? { groupId: null, groupType: null, telegramChatId: telegramUserId, telegramChatType: "private" as const }
      : { groupId: family.groupId, groupType: "family_private" as const, telegramChatId: FAMILY_CHAT, telegramChatType: "supergroup" as const }),
  };
}

async function remind(family: Family, person: "masha" | "petya", scope: "family" | "personal", content: string): Promise<string> {
  const auth = authOf(family, person, scope === "family" ? "group" : "private");
  await database().query(
    `INSERT INTO user_notification_settings (user_id, timezone, timezone_source, timezone_set_at) VALUES ($1, 'Europe/Moscow', 'person', now()) ON CONFLICT DO NOTHING`, [auth.userId],
  );
  return (await reminderRepository.create(auth as never, {
    content, firstRunAt: LATER, operationKey: `${person}-${content}`, recurrence: null, replyButtons: null, scope, timezone: "Europe/Moscow",
  } as never) as { id: string }).id;
}

async function scenario(family: Family, person: "masha" | "petya", scope: "family" | "personal", title: string): Promise<string> {
  return (await agentScheduleRepository.create(authOf(family, person, scope === "family" ? "group" : "private") as never, {
    executionContext: "isolated", firstRunAt: LATER, operationKey: `${person}-${title}`, recurrence: { interval: 1, kind: "daily" },
    scenarioPrompt: "Собери сводку", scope, timezone: "UTC", title, userRequest: "Присылай сводку",
  } as never)).id;
}

/** A turn of the family's group parked on Masha's button, as a real one leaves it. */
async function parkedInGroup(family: Family): Promise<{ applicationSessionId: string; turnId: string }> {
  const session = await sessionRepository.prepareTurn({
    baseContinuationToken: `${FAMILY_CHAT}::1`, familyId: family.familyId, groupId: family.groupId, kind: "canonical", now: new Date(),
    scope: "family", telegramForumTopicId: null, userId: null,
  });
  const agentSessionId = newSessionId();
  await sessionRepository.bindAgentSession(session.id, agentSessionId);
  await createSessionHistory(database(), {
    applicationSessionId: session.id, channelState: null, compaction: { inputTokens: null, promptMessageCount: null }, history: [],
    initiatorAuth: null, parentSessionId: null, sandbox: null, sessionId: agentSessionId, source: "runtime", todo: null,
  });
  const { id: turnId } = await startMessageTurn(agentSessionId, "Удали файл");
  await database().query("UPDATE agent_turns SET status = 'waiting_input', finish_observed_at = now() WHERE id = $1", [turnId]);
  await sessionRepository.parkSession({
    applicationSessionId: session.id, pendingRequestId: "request-1", requesterTelegramUserId: MASHA, requesterUserId: family.masha,
  });
  await telegramHitlApprovalRepository.register({
    applicationSessionId: session.id, kind: "tool-approval", agentSessionId, callbackData: ["hitl:0", "hitl:1"],
    callbackOptions: [{ callbackData: "hitl:0", label: "Да", optionId: "approve" }, { callbackData: "hitl:1", label: "Нет", optionId: "cancel" }],
    promptText: "Подтверждение: удалить файл.", requestId: "request-1", telegramChatId: FAMILY_CHAT, telegramChatType: "supergroup",
    telegramMessageId: "77", telegramMessageThreadId: null, telegramUserId: MASHA, toolCallId: "call-1", toolInputHash: "a".repeat(64), toolName: "remove_file",
  });
  return { applicationSessionId: session.id, turnId };
}

function telegramAnswers(overrides: Record<string, unknown> = {}): void {
  callTelegramApi.mockImplementation(async ({ body, method }: { body: { user_id?: number }; method: string }) => {
    const result = method === "getMe" ? { id: BOT_ID }
      : method === "getChatMember" && body.user_id === BOT_ID ? { can_restrict_members: true, status: "administrator", ...overrides }
      : method === "getChatMember" ? { status: "member" } : true;
    return { body: { ok: true, result }, ok: true, status: 200 };
  });
}

function calls(method: string): Record<string, unknown>[] {
  return callTelegramApi.mock.calls.map(([call]) => call as { body: Record<string, unknown>; method: string })
    .filter((call) => call.method === method).map((call) => call.body);
}

async function rows<T extends object>(sql: string, values: readonly unknown[] = []): Promise<T[]> {
  return (await database().query<T>(sql, [...values])).rows;
}

describeWithDatabase("removing a family member", () => {
  const stopRevoked = vi.fn();

  beforeEach(async () => {
    await database().query("TRUNCATE families, users, agent_session_state, agent_turns, operational_incidents CASCADE");
    vi.clearAllMocks();
    stopSandboxThreads.mockResolvedValue(undefined);
    publish.mockResolvedValue(undefined);
    stopRevoked.mockResolvedValue(1);
    registerRunningTurns({ stopRevoked });
    telegramAnswers();
  });
  afterAll(async () => {
    registerRunningTurns(null);
    await closeDatabase();
  });

  it("closes access, passes on the shared reminders, stops the rest and touches nobody else", async () => {
    const family = await createFamily();
    const target = { familyId: family.familyId, memberDisplayName: "Маша", memberUserId: family.masha, ownerUserId: family.owner };
    const shared = await remind(family, "masha", "family", "Вынести мусор");
    const own = await remind(family, "masha", "personal", "Позвонить маме");
    const petyas = await remind(family, "petya", "family", "Полить цветы");
    const digest = await scenario(family, "masha", "family", "Дайджест");
    const running = await scenario(family, "masha", "personal", "Погода");
    const petyasScenario = await scenario(family, "petya", "personal", "Курсы");
    await database().query(
      "UPDATE agent_schedules SET status = 'leased', lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 hour' WHERE id = $1", [running],
    );
    const task = await createTestTask({ familyId: family.familyId, telegramChatId: MASHA, userId: family.masha });
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: `${MASHA}::`, familyId: family.familyId, groupId: null, kind: "canonical", now: new Date(),
      scope: "personal", telegramForumTopicId: null, userId: family.masha,
    });
    const card = memberRemovalPrompt(await findMemberApprovalSubject({ familyId: family.familyId, memberUserId: family.masha }), "Маша");
    expect(card).toContain("Кого: Маша (Telegram ID 5002)");
    expect(card).toContain("Общие напоминания: 1, перейдут к вам");
    expect(card).toContain("Общие сценарии, встанут на паузу: «Дайджест»");
    // A person's own scenario is named to nobody else.
    expect(card).toContain("Личные сценарии: 1");
    expect(card).not.toContain("Погода");
    // Nothing of theirs is connected: the card does not speak of it.
    expect(card).not.toContain("Будет отключено");
    expect(card).toContain("«Дом»");

    const result = await removeFamilyMember(target);

    expect(result).toMatchObject({
      disconnectedServices: [], familyGroups: [{ outcome: "removed", title: "Дом" }], familyRemindersNowYours: 1,
      ownerMustDo: [], pausedPersonalReminders: 1, pausedPersonalScenarios: 1, pausedSharedScenarios: ["Дайджест"], removed: true,
    });
    await expect(telegramRepository.findIdentity(MASHA)).resolves.toBeNull();
    await expect(isFormerMember(MASHA, family.familyId)).resolves.toBe(true);
    await expect(accessWasClosed(MASHA)).resolves.toBe(true);
    expect(await rows("SELECT id, author_user_id, status::text FROM reminders ORDER BY content")).toEqual([
      { author_user_id: family.owner, id: shared, status: "active" },
      { author_user_id: family.masha, id: own, status: "paused" },
      { author_user_id: family.petya, id: petyas, status: "active" },
    ]);
    expect(await rows("SELECT id, status::text, pause_requested FROM agent_schedules ORDER BY title")).toEqual([
      { id: digest, pause_requested: false, status: "paused" },
      { id: petyasScenario, pause_requested: false, status: "active" },
      { id: running, pause_requested: true, status: "leased" },
    ]);
    expect((await backgroundTaskRepository.find(task.id))?.state).toBe("stopped");
    expect(stopRevoked).toHaveBeenCalledOnce();
    expect(stopSandboxThreads.mock.calls[0]![0]).toContain(session.sandboxSessionId);
    expect(calls("banChatMember")).toEqual([{ chat_id: FAMILY_CHAT, user_id: Number(MASHA) }]);

    // The next minutes: nobody is told that a scenario or a reminder of a removed person failed.
    const now = new Date("2099-01-02T00:00:00Z");
    await agentScheduleDispatchRepository.claimDue({ leaseMilliseconds: 60_000, limit: 10, now });
    await reminderDispatchRepository.claimDue({ leaseMilliseconds: 60_000, limit: 10, now });
    expect(await rows("SELECT code FROM operational_incidents")).toEqual([]);
    expect(await rows("SELECT status::text FROM agent_schedules WHERE author_user_id = $1", [family.masha])).toEqual([{ status: "paused" }, { status: "paused" }]);
  });

  it("keeps a reminder that calls the person by name as theirs, and tells what became of the shared ones", async () => {
    const family = await createFamily();
    const night = await remind(family, "masha", "family", "Закрыть ворота");
    const pills = await remind(family, "masha", "family", "Выпить таблетку");
    await database().query("UPDATE reminders SET mention_telegram_user_id = $1, mention_name = 'Маша' WHERE id = $2", [MASHA, pills]);
    // 09:00 UTC is noon in Moscow: inside these quiet hours of the owner's.
    await database().query(
      `INSERT INTO user_notification_settings (user_id, timezone, timezone_source, timezone_set_at, quiet_start, quiet_end)
       VALUES ($1, 'Europe/Moscow', 'person', now(), '11:00', '13:00')`, [family.owner],
    );
    for (const [scope, owner, group, content] of [["family", null, family.groupId, "Врач в субботу"], ["personal", family.masha, null, "Стрижка"]] as const) {
      await database().query(
        `INSERT INTO reminder_timezone_waits (family_id, author_user_id, owner_user_id, group_id, scope, content, telegram_chat_id, local_first_run,
                                              operation_key, input_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'chat', '2099-01-03T10:00', $6, repeat('a', 64), '2099-01-04')`,
        [family.familyId, family.masha, owner, group, scope, content],
      );
    }

    const target = { familyId: family.familyId, memberDisplayName: "Маша", memberUserId: family.masha, ownerUserId: family.owner };
    const result = await removeFamilyMember(target);

    expect(result).toMatchObject({ familyRemindersNowYours: 1, pausedPersonalReminders: 1 });
    expect(result.ownerMustDo).toEqual([
      expect.stringContaining("«Закрыть ворота» теперь ваше и попадает в ваши тихие часы"),
      expect.stringContaining("«Врач в субботу» (03.01.2099 10:00) так и не было поставлено"),
    ]);
    expect(await rows("SELECT id, author_user_id, status::text FROM reminders ORDER BY content")).toEqual([
      { author_user_id: family.masha, id: pills, status: "paused" },
      { author_user_id: family.owner, id: night, status: "active" },
    ]);
    expect(await rows("SELECT content, status FROM reminder_timezone_waits ORDER BY content")).toEqual([
      { content: "Врач в субботу", status: "deleted" }, { content: "Стрижка", status: "waiting" },
    ]);

    // Finished, the removal has nothing left to tell; cut short by a crash, its repeat names the lost reminder again.
    expect((await removeFamilyMember(target)).ownerMustDo).toEqual([]);
    await database().query("UPDATE former_family_members SET cleaned_up_at = NULL");
    expect((await removeFamilyMember(target)).ownerMustDo).toEqual([expect.stringContaining("«Врач в субботу»")]);

    // The owner may still take the marked one over: resumed, it is theirs and calls nobody.
    await reminderRepository.update(authOf(family, "owner", "group") as never, pills, { enabled: true, operationKey: "owner-resumes" } as never);
    expect(await rows("SELECT author_user_id, mention_name, status::text FROM reminders WHERE id = $1", [pills]))
      .toEqual([{ author_user_id: family.owner, mention_name: null, status: "active" }]);
  });

  it("ends a confirmation that waited for the person in the family's group", async () => {
    const family = await createFamily();
    const parked = await parkedInGroup(family);

    await removeFamilyMember({ familyId: family.familyId, memberDisplayName: "Маша", memberUserId: family.masha, ownerUserId: family.owner });

    expect(await rows("SELECT status, error_code FROM agent_turns WHERE id = $1", [parked.turnId]))
      .toEqual([{ error_code: "AGENT_TURN_ACCESS_REVOKED", status: "failed" }]);
    expect(await rows("SELECT pending_operation, retired_at IS NOT NULL AS retired FROM conversation_sessions WHERE id = $1", [parked.applicationSessionId]))
      .toEqual([{ pending_operation: false, retired: true }]);
    expect(await rows("SELECT id FROM telegram_hitl_approvals")).toEqual([]);
    expect(calls("editMessageText")).toEqual([expect.objectContaining({
      message_id: 77, reply_markup: { inline_keyboard: [] }, text: expect.stringContaining("Действие не выполнено"),
    })]);
  });

  it("finishes on a repeat what failed the first time", async () => {
    const family = await createFamily();
    const target = { familyId: family.familyId, memberDisplayName: "Маша", memberUserId: family.masha, ownerUserId: family.owner };
    await remind(family, "masha", "family", "Вынести мусор");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    stopSandboxThreads.mockRejectedValueOnce(new Error("runner is down"));
    telegramAnswers({ status: "member" });

    const first = await removeFamilyMember(target);
    expect(first.ownerMustDo).toEqual([
      "Если человек состоит в группе «Дом», удалите его оттуда сами: у бота там нет права удалять участников.",
      expect.stringContaining("не удалось: остановить программы в песочнице"),
    ]);
    const listed = async () => (await memberRepository.list({ familyId: family.familyId, ownerUserId: family.owner })).formerMembers;
    expect(await listed()).toEqual([expect.objectContaining({ cleanupFinished: false, displayName: "Маша", memberUserId: family.masha })]);
    telegramAnswers();
    const second = await removeFamilyMember(target);
    logged.mockRestore();
    expect(await listed()).toEqual([expect.objectContaining({ cleanupFinished: true })]);

    expect(second).toMatchObject({ alreadyRemoved: true, familyRemindersNowYours: 0, ownerMustDo: [] });
    expect(calls("banChatMember")).toHaveLength(1);
    expect(await rows("SELECT id FROM audit_events WHERE event_type = 'member.removed'")).toHaveLength(1);
  });

  it("refuses the owner, a wrong name, a stranger and a caller who is no longer the owner", async () => {
    const family = await createFamily();
    const target = { familyId: family.familyId, memberDisplayName: "Маша", memberUserId: family.masha, ownerUserId: family.owner };

    await expect(removeFamilyMember({ ...target, memberDisplayName: "Анна", memberUserId: family.owner })).rejects.toMatchObject({ code: "AGENT_MEMBER_IS_OWNER" });
    await expect(removeFamilyMember({ ...target, memberDisplayName: "Марина" })).rejects.toMatchObject({ code: "AGENT_MEMBER_NOT_FOUND" });
    await expect(removeFamilyMember({ ...target, memberUserId: family.familyId })).rejects.toMatchObject({ code: "AGENT_MEMBER_NOT_FOUND" });
    await expect(removeFamilyMember({ ...target, ownerUserId: family.petya })).rejects.toMatchObject({ code: "AGENT_OWNER_REQUIRED" });

    expect(await rows("SELECT user_id FROM family_memberships")).toHaveLength(3);
    expect(stopRevoked).not.toHaveBeenCalled();
    expect(calls("banChatMember")).toEqual([]);
  });

  it("brings the person back by an ordinary invitation, and not by a guest link", async () => {
    const family = await createFamily();
    const own = await remind(family, "masha", "personal", "Позвонить маме");
    await removeFamilyMember({ familyId: family.familyId, memberDisplayName: "Маша", memberUserId: family.masha, ownerUserId: family.owner });
    const profile = { displayName: "Маша", telegramUserId: MASHA };
    const guestLink = await familyRepository.createInvitation(family.familyId, family.owner, "guest-link", "guest");
    await expect(familyRepository.claimInvitation(guestLink.code, profile)).resolves.toBe("former_member");
    const link = await familyRepository.createInvitation(family.familyId, family.owner, "family-link", "member");

    await expect(familyRepository.claimInvitation(link.code, profile)).resolves.toBe("pending");
    const [candidate] = await familyRepository.listPendingInvitations(family.familyId, family.owner);
    expect(candidate).toMatchObject({ displayName: "Маша", wasMember: true });
    // Repeated after a crash, the approval still says they are back: the ban in the group may not be lifted yet.
    const approve = async (operationKey: string) => await familyRepository.approveInvitation({
      approvedBy: family.owner, candidateDisplayName: "Маша", candidateTelegramUserId: MASHA, familyId: family.familyId,
      invitationId: candidate!.invitationId, operationKey,
    });
    for (const operationKey of ["approve-1", "approve-2"]) await expect(approve(operationKey)).resolves.toEqual({ approved: true, returned: true });

    await expect(telegramRepository.findIdentity(MASHA)).resolves.toMatchObject({ role: "member", userId: family.masha });
    await expect(accessWasClosed(MASHA)).resolves.toBe(false);
    expect(await rows("SELECT id, status::text FROM reminders")).toEqual([{ id: own, status: "paused" }]);
    await expect(memberRepository.list({ familyId: family.familyId, ownerUserId: family.owner })).resolves.toMatchObject({ formerMembers: [] });

    // Removed once more, they do not come back by repeating the old approval.
    await removeFamilyMember({ familyId: family.familyId, memberDisplayName: "Маша", memberUserId: family.masha, ownerUserId: family.owner });
    await expect(approve("approve-3")).rejects.toMatchObject({ code: "AGENT_INVITATION_NOT_APPROVABLE" });
  });
});
