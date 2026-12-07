/**
 * A press of "send again" under the notice of a broken answer (#589).
 *
 * Constructs covered:
 * - The press is answered at once, before the answer goes; the answer goes under the press's own key,
 *   and the button leaves the notice once Telegram confirmed it.
 * - The same press seen again — by the chat queue after the arrival step, or after a crash — sends
 *   nothing; a second press waits for the first; an unclear resend leaves the button.
 * - A failure before any decision leaves an arrival's press to the queue, and tells a queue's press to
 *   try again; a failure after the claim gives the offer back. A long resend keeps its lease alive.
 * - Each refusal says why, with its code: expired, unknown, no access, an unreadable plan, Telegram's no.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TelegramCallbackQuery } from "../../runtime/telegram/inbound.js";
import { TELEGRAM_ANSWER_PLAN_VERSION, type TelegramAnswerPlan } from "../telegram-answer-delivery.js";
import { createAnswerResendCallbackHandler, isAnswerResendCallback } from "./answer-resend-callback.js";

const TOKEN = "AAAAAAAAAAAAAAAAAAAAAA";

const plan: TelegramAnswerPlan = {
  agentSessionId: "wrun_1",
  agentTurnId: "turn_1",
  applicationSessionId: "app-1",
  finishReason: "stop",
  journal: { conversationId: null, forumTopicId: null, groupId: null, replyToEntryId: null },
  message: "Ответ",
  replyButtonAttributes: null,
  replyButtonRows: null,
  replyParameters: null,
  routeMessageThreadId: null,
  scheduled: null,
  scheduledSession: false,
  target: { botUsername: "osinara_bot", chatId: "101", chatType: "private", messageThreadId: null },
  workspace: null,
};

function press(data = `rs:${TOKEN}`, message: TelegramCallbackQuery["message"] | null = {
  chat: { id: "101", type: "private" }, messageId: "900",
}): TelegramCallbackQuery {
  return { data, from: { id: "101", isBot: false }, id: "cb-1", ...(message === null ? {} : { message }), raw: {} };
}

function claimed(overrides: Record<string, unknown> = {}) {
  return {
    offer: {
      attempts: 1, deliveryInput: JSON.parse(JSON.stringify(plan)), formatVersion: TELEGRAM_ANSWER_PLAN_VERSION,
      id: "offer-1", leaseToken: "lease-1", messageThreadId: null, noticeMessageId: "900", telegramChatId: "101",
      ...overrides,
    },
    status: "claimed" as const,
  };
}

const repository = { claimResend: vi.fn(), finishResend: vi.fn(), recordPress: vi.fn(), renewResend: vi.fn() };
const telegram = { answer: vi.fn(), markRefused: vi.fn(), removeButton: vi.fn() };
const hasAccess = vi.fn();
const resend = vi.fn();
const decide = createAnswerResendCallbackHandler({ hasAccess, renewEveryMilliseconds: 5, repository, resend, telegram });
const handle = (query: TelegramCallbackQuery, updateId: string) => decide(query, updateId, "queue");

describe("answer resend press", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    hasAccess.mockResolvedValue(true);
    repository.claimResend.mockResolvedValue(claimed());
    repository.recordPress.mockResolvedValue(true);
    repository.renewResend.mockResolvedValue(true);
    resend.mockResolvedValue({ status: "resent" });
  });

  it("recognises only its own buttons", async () => {
    expect(isAnswerResendCallback(`rs:${TOKEN}`)).toBe(true);
    expect(isAnswerResendCallback("su:a:abc")).toBe(false);
    expect(isAnswerResendCallback(undefined)).toBe(false);
    expect(await handle(press("su:a:abcdefabcdefab"), "7001")).toBe(false);
    expect(repository.claimResend).not.toHaveBeenCalled();
  });

  it("answers the press at once, sends the answer under the press's own key and takes the button away", async () => {
    const order: string[] = [];
    telegram.answer.mockImplementation(async () => { order.push("answer"); });
    resend.mockImplementation(async () => { order.push("resend"); return { status: "resent" }; });

    expect(await handle(press(), "7001")).toBe(true);

    expect(repository.claimResend).toHaveBeenCalledWith({ messageId: "900", telegramChatId: "101", token: TOKEN, updateId: "7001" });
    expect(order).toEqual(["answer", "resend"]);
    expect(telegram.answer).toHaveBeenCalledWith("cb-1", "Отправляю ответ ещё раз.", false);
    expect(resend).toHaveBeenCalledWith(plan, "turn_1/resend/7001");
    expect(repository.finishResend).toHaveBeenCalledWith("offer-1", "lease-1", { status: "resent" });
    expect(telegram.removeButton).toHaveBeenCalledWith("101", "900");
  });

  it("sends nothing for a press that was already decided", async () => {
    repository.claimResend.mockResolvedValue({ status: "decided" });

    expect(await handle(press(), "7001")).toBe(true);

    expect(resend).not.toHaveBeenCalled();
    expect(telegram.answer).not.toHaveBeenCalled();
  });

  it("leaves the button when the resend was unclear again", async () => {
    resend.mockResolvedValue({ status: "unclear" });

    await handle(press(), "7001");

    expect(repository.finishResend).toHaveBeenCalledWith("offer-1", "lease-1",
      { diagnosticCode: "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS", status: "offered" });
    expect(telegram.removeButton).not.toHaveBeenCalled();
  });

  it("leaves the button after an internal failure of the resend", async () => {
    resend.mockResolvedValue({ status: "failed" });

    await handle(press(), "7001");

    expect(repository.finishResend).toHaveBeenCalledWith("offer-1", "lease-1",
      { diagnosticCode: "AGENT_ANSWER_RESEND_FAILED", status: "offered" });
    expect(telegram.removeButton).not.toHaveBeenCalled();
  });

  it("says in the notice that Telegram refused the answer, and takes the button away", async () => {
    resend.mockResolvedValue({ status: "refused" });

    await handle(press(), "7001");

    expect(repository.finishResend).toHaveBeenCalledWith("offer-1", "lease-1",
      { diagnosticCode: "AGENT_ANSWER_RESEND_REFUSED", status: "failed" });
    expect(telegram.markRefused).toHaveBeenCalledWith("101", "900");
  });

  it.each([
    [{ status: "in_progress" }, "Уже отправляю — подождите немного.", false, false],
    [{ status: "not_ready" }, "Подождите пару секунд и нажмите ещё раз.", false, false],
    [{ status: "resent" }, "Ответ уже отправлен ещё раз.", false, true],
    [{ diagnosticCode: "AGENT_ANSWER_RESEND_REFUSED", status: "failed" }, "Telegram не принял этот ответ. Код: AGENT_ANSWER_RESEND_REFUSED", true, false],
    [{ diagnosticCode: "AGENT_ANSWER_RESEND_STALE", status: "failed" },
      "Не удалось отправить ответ повторно: после обновления бота сохранённый ответ не читается. Код: AGENT_ANSWER_RESEND_STALE", true, false],
    [{ status: "expired" }, "Прошло больше суток — этот ответ уже не отправить повторно. Код: AGENT_ANSWER_RESEND_EXPIRED", true, true],
    [{ status: "unknown" }, "Эта кнопка больше не действует. Код: AGENT_ANSWER_RESEND_UNKNOWN", true, true],
  ])("answers a press of an offer that is %j without sending", async (claim, text, alert, removed) => {
    repository.claimResend.mockResolvedValue(claim);

    await handle(press(), "7001");

    expect(resend).not.toHaveBeenCalled();
    expect(telegram.answer).toHaveBeenCalledWith("cb-1", text, alert);
    expect(telegram.removeButton).toHaveBeenCalledTimes(removed ? 1 : 0);
  });

  it("refuses a press without its message or with a malformed token once, without claiming", async () => {
    await handle(press(`rs:${TOKEN}`, null), "7001");
    await handle(press("rs:short"), "7002");
    repository.recordPress.mockResolvedValue(false);
    await handle(press("rs:short"), "7002");

    expect(repository.claimResend).not.toHaveBeenCalled();
    expect(repository.recordPress).toHaveBeenCalledWith("7002", "rs:short");
    expect(telegram.answer).toHaveBeenCalledTimes(2);
    expect(telegram.answer).toHaveBeenCalledWith("cb-1", "Эта кнопка больше не действует. Код: AGENT_ANSWER_RESEND_UNKNOWN", true);
  });

  it("leaves a press the arrival could not decide to the chat queue, without a word", async () => {
    repository.claimResend.mockRejectedValue(new Error("connection terminated"));

    await expect(decide(press(), "7001", "arrival")).rejects.toThrow("connection terminated");

    expect(telegram.answer).not.toHaveBeenCalled();
    expect(resend).not.toHaveBeenCalled();
  });

  it("gives the offer back when the application failed after the claim, and says so once", async () => {
    hasAccess.mockRejectedValue(new Error("connection terminated"));

    expect(await handle(press(), "7001")).toBe(true);

    expect(repository.finishResend).toHaveBeenCalledWith("offer-1", "lease-1", { diagnosticCode: "AGENT_ANSWER_RESEND_FAILED", status: "offered" });
    expect(telegram.answer).toHaveBeenCalledTimes(1);
    expect(telegram.answer).toHaveBeenCalledWith("cb-1",
      "Не удалось отправить ответ повторно из-за сбоя. Попробуйте ещё раз. Код: AGENT_ANSWER_RESEND_FAILED", true);
  });

  it("records a confirmed resend again when its first record failed, and never offers it again", async () => {
    repository.finishResend.mockRejectedValueOnce(new Error("connection terminated")).mockResolvedValue(true);

    await handle(press(), "7001");

    expect(repository.finishResend.mock.calls.map((call) => call[2])).toEqual([{ status: "resent" }, { status: "resent" }]);
    expect(telegram.answer).toHaveBeenCalledTimes(1);
    expect(telegram.answer).toHaveBeenCalledWith("cb-1", "Отправляю ответ ещё раз.", false);
  });

  it("gives the offer back when the resend itself failed before anything went", async () => {
    resend.mockRejectedValue(new Error("unexpected"));

    await handle(press(), "7001");

    expect(repository.finishResend).toHaveBeenCalledWith("offer-1", "lease-1", { diagnosticCode: "AGENT_ANSWER_RESEND_FAILED", status: "offered" });
    expect(telegram.answer).toHaveBeenCalledTimes(1);
  });

  it("keeps the lease alive while a long resend runs, and stops after it", async () => {
    let finish: (result: { status: "resent" }) => void = () => undefined;
    resend.mockReturnValue(new Promise((resolve) => { finish = resolve; }));

    const pressed = handle(press(), "7001");
    await vi.waitFor(() => expect(repository.renewResend).toHaveBeenCalledWith("offer-1", "lease-1"));
    finish({ status: "resent" });
    await pressed;
    const renewals = repository.renewResend.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(repository.renewResend.mock.calls.length).toBe(renewals);
  });

  it("refuses a person who lost access to the chat and keeps the offer", async () => {
    hasAccess.mockResolvedValue(false);

    await handle(press(), "7001");

    expect(resend).not.toHaveBeenCalled();
    expect(repository.finishResend).toHaveBeenCalledWith("offer-1", "lease-1",
      { diagnosticCode: "AGENT_ANSWER_RESEND_FORBIDDEN", status: "offered" });
    expect(telegram.answer).toHaveBeenCalledWith("cb-1", "Бот больше не может писать в этот чат. Код: AGENT_ANSWER_RESEND_FORBIDDEN", true);
  });

  it("refuses an answer kept by a release whose plan had another shape", async () => {
    repository.claimResend.mockResolvedValue(claimed({ formatVersion: TELEGRAM_ANSWER_PLAN_VERSION + 1 }));

    await handle(press(), "7001");

    expect(resend).not.toHaveBeenCalled();
    expect(repository.finishResend).toHaveBeenCalledWith("offer-1", "lease-1",
      { diagnosticCode: "AGENT_ANSWER_RESEND_STALE", status: "failed" });
    expect(telegram.answer).toHaveBeenCalledWith("cb-1",
      "Не удалось отправить ответ повторно: после обновления бота сохранённый ответ не читается. Код: AGENT_ANSWER_RESEND_STALE", true);
    expect(telegram.removeButton).toHaveBeenCalledWith("101", "900");
  });

  it("tells the person in the queue to press again when the database failed before anything was decided", async () => {
    repository.claimResend.mockRejectedValue(new Error("connection terminated"));

    expect(await handle(press(), "7001")).toBe(true);

    expect(resend).not.toHaveBeenCalled();
    expect(telegram.answer).toHaveBeenCalledWith("cb-1",
      "Не удалось отправить ответ повторно из-за сбоя. Попробуйте ещё раз. Код: AGENT_ANSWER_RESEND_FAILED", true);
  });

  it("keeps the decision when Telegram's interface calls fail after it", async () => {
    telegram.answer.mockRejectedValue(new Error("query is too old"));
    telegram.removeButton.mockRejectedValue(new Error("message is not modified"));

    await expect(handle(press(), "7001")).resolves.toBe(true);

    expect(repository.finishResend).toHaveBeenCalledWith("offer-1", "lease-1", { status: "resent" });
  });
});
