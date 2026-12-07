/**
 * The notice with the "send again" button for a broken answer (#589).
 *
 * Constructs covered:
 * - The notice goes once to the answer's chat and topic, as a reply to the person's message, with the
 *   button carrying the offer's token; the offer then waits for a press.
 * - A network failure or an unclear answer fails the notice once, for the on-call alert; a refusal of
 *   the chat fails it quietly; a rate limit is waited out within ten minutes; a dead sender's notice
 *   is failed, never sent again.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TELEGRAM_ANSWER_PLAN_VERSION, type TelegramAnswerPlan } from "../telegram-answer-delivery.js";
import { createAnswerResendNoticeDispatcher } from "./answer-resend-notices.js";

const NOW = new Date("2026-12-07T12:00:00Z");

const plan: TelegramAnswerPlan = {
  agentSessionId: "wrun_1",
  agentTurnId: "turn_1",
  applicationSessionId: "app-1",
  finishReason: "stop",
  journal: { conversationId: null, forumTopicId: "77", groupId: "group-1", replyToEntryId: null },
  message: "Ответ",
  replyButtonAttributes: null,
  replyButtonRows: null,
  replyParameters: { allow_sending_without_reply: true, message_id: 55 },
  routeMessageThreadId: 77,
  scheduled: null,
  scheduledSession: false,
  target: { botUsername: "osinara_bot", chatId: "-1001", chatType: "supergroup", messageThreadId: 77 },
  workspace: null,
};

function claim(overrides: Record<string, unknown> = {}) {
  return {
    createdAt: new Date(NOW.getTime() - 30_000),
    deliveryInput: JSON.parse(JSON.stringify(plan)),
    formatVersion: TELEGRAM_ANSWER_PLAN_VERSION,
    id: "offer-1",
    leaseToken: "lease-1",
    messageThreadId: "77",
    telegramChatId: "-1001",
    token: "AAAAAAAAAAAAAAAAAAAAAA",
    ...overrides,
  };
}

const repository = {
  claimNotices: vi.fn(),
  deferNotice: vi.fn(),
  failStaleNotices: vi.fn(),
  markNoticeFailed: vi.fn(),
  markOffered: vi.fn(),
};
const call = vi.fn();
const dispatch = createAnswerResendNoticeDispatcher({ call, now: () => NOW, repository });

function lines(spy: { mock: { calls: unknown[][] } }): unknown[] {
  return spy.mock.calls.map((args) => JSON.parse(String(args[0])));
}

describe("answer resend notices", () => {
  let errorLog: ReturnType<typeof vi.spyOn>;
  let warnLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    repository.failStaleNotices.mockResolvedValue([]);
    repository.claimNotices.mockResolvedValueOnce([claim()]).mockResolvedValue([]);
  });

  it("sends the notice to the answer's chat and topic as a reply, with the offer's button", async () => {
    call.mockResolvedValue({ body: { ok: true, result: { message_id: 901 } }, ok: true, status: 200 });

    expect(await dispatch()).toBe(1);

    expect(call).toHaveBeenCalledOnce();
    expect(call).toHaveBeenCalledWith("sendMessage", {
      chat_id: "-1001",
      message_thread_id: 77,
      reply_markup: { inline_keyboard: [[{ callback_data: "rs:AAAAAAAAAAAAAAAAAAAAAA", text: "Отправить ещё раз" }]] },
      reply_parameters: { allow_sending_without_reply: true, message_id: 55 },
      text: "Связь с Telegram оборвалась при отправке ответа",
    });
    expect(repository.markOffered).toHaveBeenCalledWith("offer-1", "lease-1", "901");
  });

  it("claims one notice at a time, so each lease covers only its own send", async () => {
    repository.claimNotices.mockReset()
      .mockResolvedValueOnce([claim()]).mockResolvedValueOnce([claim({ id: "offer-2" })]).mockResolvedValue([]);
    call.mockResolvedValue({ body: { ok: true, result: { message_id: 903 } }, ok: true, status: 200 });

    expect(await dispatch()).toBe(2);

    expect(repository.claimNotices.mock.calls.every((args) => args[0] === 1)).toBe(true);
    expect(repository.markOffered).toHaveBeenCalledTimes(2);
  });

  it("fails the notice once on a network failure, for the on-call alert", async () => {
    call.mockRejectedValue(new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }));

    expect(await dispatch()).toBe(0);

    expect(call).toHaveBeenCalledOnce();
    expect(repository.markNoticeFailed).toHaveBeenCalledWith("offer-1", "lease-1", "AGENT_TELEGRAM_RESEND_NOTICE_FAILED");
    expect(lines(errorLog)).toContainEqual(expect.objectContaining({
      causeCode: "ECONNRESET", code: "AGENT_TELEGRAM_RESEND_NOTICE_FAILED", offerId: "offer-1",
    }));
  });

  it.each([
    ["a server error", { body: { ok: false }, ok: false, status: 502 }],
    ["an answer without the message", { body: { ok: true, result: {} }, ok: true, status: 200 }],
    // A bad request may be a fault in the notice itself: only the alert would reveal it.
    ["a bad request", { body: { description: "Bad Request: BUTTON_DATA_INVALID", ok: false }, ok: false, status: 400 }],
  ])("fails the notice for the alert on %s", async (_name, response) => {
    call.mockResolvedValue(response);

    await dispatch();

    expect(repository.markNoticeFailed).toHaveBeenCalledWith("offer-1", "lease-1", "AGENT_TELEGRAM_RESEND_NOTICE_FAILED");
    expect(lines(errorLog)).toContainEqual(expect.objectContaining({ code: "AGENT_TELEGRAM_RESEND_NOTICE_FAILED" }));
  });

  it.each([
    ["the bot is blocked", { body: { description: "Forbidden: bot was blocked by the user", ok: false }, ok: false, status: 403 }],
    ["the bot was removed from the group", { body: { description: "Forbidden: bot was kicked from the supergroup chat", ok: false }, ok: false, status: 403 }],
  ])("fails the notice quietly when %s", async (_name, response) => {
    call.mockResolvedValue(response);

    await dispatch();

    expect(repository.markNoticeFailed).toHaveBeenCalledWith("offer-1", "lease-1", "AGENT_TELEGRAM_RESEND_NOTICE_REFUSED");
    expect(lines(warnLog)).toContainEqual(expect.objectContaining({ code: "AGENT_TELEGRAM_RESEND_NOTICE_REFUSED", status: response.status }));
    expect(lines(errorLog)).not.toContainEqual(expect.objectContaining({ code: "AGENT_TELEGRAM_RESEND_NOTICE_FAILED" }));
  });

  it("fails the notice quietly when the group was disconnected meanwhile", async () => {
    call.mockRejectedValue(new Error("AGENT_GROUP_DISCONNECTED_SEND_BLOCKED: sendMessage to a disconnected group was not sent"));

    await dispatch();

    expect(repository.markNoticeFailed).toHaveBeenCalledWith("offer-1", "lease-1", "AGENT_TELEGRAM_RESEND_NOTICE_REFUSED");
  });

  it("waits out Telegram's rate limit, but not past ten minutes from the break", async () => {
    call.mockResolvedValue({ body: { ok: false, parameters: { retry_after: 30 } }, ok: false, status: 429 });

    await dispatch();
    expect(repository.deferNotice).toHaveBeenCalledWith("offer-1", "lease-1", new Date(NOW.getTime() + 30_000));
    expect(repository.markNoticeFailed).not.toHaveBeenCalled();

    vi.clearAllMocks();
    repository.failStaleNotices.mockResolvedValue([]);
    repository.claimNotices.mockResolvedValueOnce([claim({ createdAt: new Date(NOW.getTime() - 9.9 * 60_000) })]).mockResolvedValue([]);
    await dispatch();
    expect(repository.deferNotice).not.toHaveBeenCalled();
    expect(repository.markNoticeFailed).toHaveBeenCalledWith("offer-1", "lease-1", "AGENT_TELEGRAM_RESEND_NOTICE_FAILED");
  });

  it("fails a notice whose kept plan it cannot read, without sending", async () => {
    repository.claimNotices.mockReset().mockResolvedValueOnce([claim({ formatVersion: TELEGRAM_ANSWER_PLAN_VERSION + 1 })]).mockResolvedValue([]);

    await dispatch();

    expect(call).not.toHaveBeenCalled();
    expect(repository.markNoticeFailed).toHaveBeenCalledWith("offer-1", "lease-1", "AGENT_ANSWER_RESEND_STALE");
    expect(lines(errorLog)).toContainEqual(expect.objectContaining({ code: "AGENT_TELEGRAM_RESEND_NOTICE_FAILED", reason: "plan_unreadable" }));
  });

  it("reports a notice whose sender died, which is never sent again", async () => {
    repository.failStaleNotices.mockResolvedValue(["offer-9"]);
    repository.claimNotices.mockReset().mockResolvedValue([]);

    await dispatch();

    expect(call).not.toHaveBeenCalled();
    expect(lines(errorLog)).toContainEqual(expect.objectContaining({
      code: "AGENT_TELEGRAM_RESEND_NOTICE_FAILED", offerId: "offer-9", reason: "sender_died",
    }));
  });

  it("sends a scenario's notice to the chat itself when the answer replied to no one", async () => {
    repository.claimNotices.mockReset().mockResolvedValueOnce([claim({
      deliveryInput: { ...JSON.parse(JSON.stringify(plan)), replyParameters: null, target: { ...plan.target, messageThreadId: null } },
      messageThreadId: null,
    })]).mockResolvedValue([]);
    call.mockResolvedValue({ body: { ok: true, result: { message_id: 902 } }, ok: true, status: 200 });

    await dispatch();

    const body = call.mock.calls[0]![1];
    expect(body).not.toHaveProperty("reply_parameters");
    expect(body).not.toHaveProperty("message_thread_id");
  });
});
