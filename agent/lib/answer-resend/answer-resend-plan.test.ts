/**
 * The kept answer comes back as it was written (#589): a button field the reader does not know would be dropped in
 * silence, and the button would go out as another one.
 */
import { describe, expect, it } from "vitest";

import type { ReplyButton } from "../reply-buttons/reply-button-contract.js";
import { TELEGRAM_ANSWER_PLAN_VERSION } from "../telegram-answer-delivery.js";
import { readAnswerResendPlan } from "./answer-resend-plan.js";

// `Required` makes a new field of a button fail this file's types until it is added here.
const EVERY_FIELD: Required<ReplyButton> = {
  color: "green",
  copyText: "SUMMER25",
  remind: { about: "Продлить полис", at: "2026-12-28T10:00", timezone: "Europe/Moscow" },
  skipScheduleId: "0f398fc5-e589-4e66-bf52-8db8aa3f7251",
  stay: true,
  text: "⏰ Напомнить",
  url: "https://example.com",
};

const PLAN = {
  agentSessionId: "session", agentTurnId: "turn", applicationSessionId: "application", finishReason: "stop",
  journal: { conversationId: null, forumTopicId: null, groupId: null, replyToEntryId: null },
  message: "Полис до 30 декабря.",
  replyButtonAttributes: { reminderOffersShown: "true", telegramChatId: "101", telegramChatType: "private", telegramUserId: "101" },
  replyButtonRows: [[EVERY_FIELD]],
  replyParameters: null, routeMessageThreadId: null, scheduled: null, scheduledSession: false,
  target: { botUsername: null, chatId: "101", chatType: "private", messageThreadId: null },
  workspace: null,
};

describe("readAnswerResendPlan", () => {
  it("keeps every field of a button and the mark that lets an offer go out", () => {
    expect(readAnswerResendPlan(TELEGRAM_ANSWER_PLAN_VERSION, JSON.parse(JSON.stringify(PLAN)))).toEqual(PLAN);
  });

  it("refuses a plan of another version", () => {
    expect(readAnswerResendPlan(TELEGRAM_ANSWER_PLAN_VERSION + 1, PLAN)).toBeNull();
  });
});
