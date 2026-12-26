/**
 * Wake-up turn tests.
 *
 * Constructs covered:
 * - The auth mirrors an ordinary turn of the same chat and carries no Telegram message coordinates,
 *   only the dispatch mark and admission deadline an ordinary turn carries too.
 * - A family-group wake-up carries the group's verified skill policy and memory scope.
 * - The canonical route matches the route an ordinary message of that chat follows.
 * - The model-facing message names the run's own coordinates and limit; the task's card is in the turn's long-task
 *   cards, not copied into the message (#618).
 * - What its schedule's check found comes with it (`schedule-run-notes.test.ts`).
 * - The planned-wakeups block marks a wake-up whose conversation changed, and shows what the server looks for.
 */
import { describe, expect, it } from "vitest";

import { EMPTY_DELIVERY_MARKER } from "../../runtime/turn/step-history.js";
import { groupCanonicalContinuationToken } from "../sessions/group-canonical-token.js";
import { formatPlannedWakeupsContext } from "./conversation-wakeup-context.js";
import type { PreparedConversationWakeup } from "./conversation-wakeup-preparation.js";
import {
  conversationCanonicalRouteToken,
  conversationWakeupAuth,
  conversationWakeupMessage,
  conversationWakeupRunId,
} from "./conversation-wakeup-turn.js";

const NOW = new Date("2026-09-25T10:00:00.000Z");
const DISPATCH = { deadlineAt: "2026-09-25T10:15:00.000Z", id: "00000000-0000-4000-8000-00000000d001" };

const wakeup: PreparedConversationWakeup = {
  applicationConversationId: "00000000-0000-4000-8000-0000000000c1",
  applicationSessionId: "00000000-0000-4000-8000-0000000000a1",
  authorUserId: "00000000-0000-4000-8000-0000000000u1",
  completedRuns: 2,
  agentSessionId: "ses_agent_1",
  familyId: "family-1",
  forumTopicId: null,
  found: null,
  groupId: null,
  idleReview: null,
  maxRuns: 6,
  messageThreadId: null,
  ownDay: { at: new Date("2026-09-25T09:59:00.000Z"), laterDayKept: false },
  recurrenceKind: "daily",
  role: "owner",
  runId: "00000000-0000-4000-8000-0000000000r1",
  sandboxSessionId: "00000000-0000-4000-8000-0000000000t1",
  scenarioPrompt: "Проверь статус заказа 6426132",
  scheduledFor: new Date("2026-09-25T09:59:00.000Z"),
  scheduleId: "00000000-0000-4000-8000-0000000000s1",
  scope: "personal",
  skillAllowlist: [],
  telegramChatId: "101",
  telegramChatType: "private",
  telegramUserId: "101",
  timezone: "Europe/Moscow",
  title: "Доставка кофе",
  userRequest: "Скажи, когда привезут кофе",
  watch: null,
};

describe("conversationWakeupAuth", () => {
  it("mirrors an ordinary private turn without any message coordinate", () => {
    const auth = conversationWakeupAuth(wakeup, NOW, DISPATCH);
    expect(auth.attributes.scheduleTimezone).toBe("Europe/Moscow");

    expect(auth).toMatchObject({
      attributes: {
        applicationSessionId: wakeup.applicationSessionId,
        familyId: "family-1",
        memoryScopes: ["personal", "family"],
        // Marks every event of the turn and bounds its admission, exactly as for a message.
        osinaraTelegramDeadlineAt: DISPATCH.deadlineAt,
        osinaraTelegramIngressId: DISPATCH.id,
        role: "owner",
        sandboxSessionId: wakeup.sandboxSessionId,
        telegramActorId: "101",
        telegramActorKind: "telegram_user",
        telegramChatId: "101",
        telegramChatType: "private",
        telegramConversationId: wakeup.applicationConversationId,
        telegramUserId: "101",
      },
      authenticator: "telegram",
      principalId: wakeup.authorUserId,
      principalType: "user",
    });
    for (const coordinate of ["telegramMessageId", "telegramTimelineEntryId", "telegramReplyToMessageId", "osinaraTelegramUpdateId", "scheduledRunId"]) {
      expect(auth.attributes).not.toHaveProperty(coordinate);
    }
    expect(conversationWakeupRunId({ current: auth })).toBe(wakeup.runId);
  });

  it("carries the family group's scope, topic and skill policy", () => {
    const auth = conversationWakeupAuth({
      ...wakeup,
      forumTopicId: "7",
      groupId: "group-1",
      messageThreadId: "7",
      scope: "family",
      skillAllowlist: ["behavior-preferences"],
      telegramChatId: "-2001",
      telegramChatType: "supergroup",
    }, NOW, DISPATCH);

    expect(auth.attributes).toMatchObject({
      groupId: "group-1",
      groupType: "family_private",
      memoryScopes: ["family"],
      skillAllowlist: ["behavior-preferences"],
      telegramForumTopicId: "7",
      telegramMessageThreadId: "7",
    });
  });
});

describe("conversationCanonicalRouteToken", () => {
  it("follows the same route as an ordinary message of that chat", () => {
    expect(conversationCanonicalRouteToken({ groupId: null, messageThreadId: null, telegramChatId: "101", telegramForumTopicId: null }))
      .toBe("101::");
    expect(conversationCanonicalRouteToken({ groupId: "group-1", messageThreadId: "7", telegramChatId: "-2001", telegramForumTopicId: "7" }))
      .toBe(groupCanonicalContinuationToken("group-1", 7));
    expect(conversationCanonicalRouteToken({ groupId: "group-1", messageThreadId: null, telegramChatId: "-2001", telegramForumTopicId: null }))
      .toBe(groupCanonicalContinuationToken("group-1", null));
  });
});

describe("conversationWakeupMessage", () => {
  it("names the run and its limit, with the current time as context", () => {
    const { context, message } = conversationWakeupMessage(wakeup, NOW);

    expect(message).toContain("<conversation_wakeup>");
    expect(message).toContain(`schedule_id: ${wakeup.scheduleId}`);
    expect(message).toContain("execution_number: 3");
    expect(message).toContain("max_runs: 6");
    // The card rides in the turn tail every turn (#618): a copy here would pile up in the history run after run.
    expect(message).not.toContain("Проверь статус заказа 6426132");
    expect(message).not.toContain("Скажи, когда привезут кофе");
    expect(message).toContain("scheduled_for_local: 2026-09-25 12:59:00 Europe/Moscow");
    expect(context.join("\n")).toContain("now: 2026-09-25T13:00:00+03:00");
    // The schedule was set in Moscow, the person has moved since: the turn's clock is theirs, like their tools'.
    expect(conversationWakeupMessage(wakeup, NOW, "Asia/Tomsk").context.join("\n")).toContain("now: 2026-09-25T17:00:00+07:00");
    // Silence is offered in the wake-up itself, never in the rules every mode reads.
    expect(message).toContain(EMPTY_DELIVERY_MARKER);
    expect(message).toContain("pause");
    expect(message).not.toContain("<event_check>");
  });

  it("carries what its schedule's check found, next to the coordinates of the run", () => {
    const { message } = conversationWakeupMessage({ ...wakeup, found: { kind: "script", output: "Запись открыта", trigger: "fired" } }, NOW);

    expect(message.indexOf("<event_check>")).toBeGreaterThan(message.indexOf("</conversation_wakeup>"));
    expect(message).toContain("Запись открыта");
    expect(message).toContain("this is the last run");
  });

  it("offers no silence where the run has to end with a message", () => {
    const watch = { condition: "true", everyMinutes: 5, kind: "script" as const, lastCheckedAt: null, lastFoundAt: null, lookedAt: NOW, quietChecks: 3, since: NOW, trouble: null };
    const lastDay = conversationWakeupMessage({ ...wakeup, recurrenceKind: "once", watch }, NOW).message;
    expect(lastDay).toContain("last day of the watch");
    expect(lastDay).not.toContain(EMPTY_DELIVERY_MARKER);
    const asked = conversationWakeupMessage({ ...wakeup, idleReview: { mustTellPerson: true, silentRuns: 3, since: NOW }, watch }, NOW).message;
    expect(asked).not.toContain(EMPTY_DELIVERY_MARKER);
    expect(conversationWakeupMessage({ ...wakeup, watch }, NOW).message).toContain(EMPTY_DELIVERY_MARKER);
  });

  it("does not call a run the last one when it only says the server cannot look", () => {
    const { message } = conversationWakeupMessage({ ...wakeup, completedRuns: 5, found: { kind: "mail", output: null, trigger: "access_lost" }, ownDay: null }, NOW);

    expect(message).not.toContain("this is the last run");
  });
});

describe("formatPlannedWakeupsContext", () => {
  it("lists open wake-ups and marks one left from an earlier conversation", () => {
    const block = formatPlannedWakeupsContext([
      {
        watch: null, completedRuns: 1, lastErrorCode: null, maxRuns: 6, nextRunAt: new Date("2026-09-25T10:10:00Z"),
        pauseRequested: false, scheduleId: "s1", status: "active", timezone: "Europe/Moscow", title: "Доставка",
      },
      {
        watch: null, completedRuns: 0, lastErrorCode: "AGENT_SCHEDULE_CONVERSATION_CHANGED", maxRuns: 3,
        nextRunAt: new Date("2026-09-25T11:00:00Z"), pauseRequested: false, scheduleId: "s2", status: "paused",
        timezone: "Europe/Moscow", title: "Сборка",
      },
    ]);

    const payload = JSON.parse(block!.split("\n").at(-2)!);
    expect(payload.wakeups).toEqual([
      expect.objectContaining({ executionsDone: 1, nextRunLocal: "2026-09-25 13:10:00 Europe/Moscow", state: "scheduled", title: "Доставка" }),
      expect.objectContaining({ state: "paused_conversation_changed", title: "Сборка" }),
    ]);
    expect(formatPlannedWakeupsContext([])).toBeNull();
    expect(payload.wakeups[0]).not.toHaveProperty("watch");
  });

  it("shows what the server looks for and since when it cannot look", () => {
    const block = formatPlannedWakeupsContext([{
      completedRuns: 0, lastErrorCode: null, maxRuns: 5, nextRunAt: new Date("2026-10-20T10:00:00Z"),
      pauseRequested: false, scheduleId: "s3", status: "active", timezone: "Europe/Moscow", title: "Запись к врачу",
      watch: {
        condition: "from:clinic.example", everyMinutes: 5, kind: "mail", lastCheckedAt: new Date("2026-09-25T09:50:00Z"), lastFoundAt: null,
        lookedAt: null, quietChecks: 40, since: new Date("2026-09-20T06:00:00Z"), trouble: { errorCode: "AGENT_MAIL_ACCESS_LOST", kind: "access_lost", since: new Date("2026-09-25T09:55:00Z"), told: true },
      },
    }]);

    expect(JSON.parse(block!.split("\n").at(-2)!).wakeups[0].watch).toEqual({
      checksWithoutFindInRow: 40,
      everyMinutes: 5,
      lastCheckedLocal: "2026-09-25 12:50:00 Europe/Moscow",
      lastFoundLocal: null,
      looksFor: "mail",
      sinceLocal: "2026-09-20 09:00:00 Europe/Moscow",
      notLookingSince: { errorCode: "AGENT_MAIL_ACCESS_LOST", reason: "access_lost", sinceLocal: "2026-09-25 12:55:00 Europe/Moscow" },
    });
  });
});
