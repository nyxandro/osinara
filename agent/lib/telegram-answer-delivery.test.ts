/**
 * The plan of a final answer, kept as plain data so a broken answer can be sent again later (#589).
 *
 * Constructs covered:
 * - The plan survives JSON unchanged, and what a later delivery reads from it — the workspace the
 *   files are read in, the person the buttons are for, the chat, topic and reply anchor — is what the
 *   live turn had, in a private chat, a family group and an external group.
 * - A turn's answer whose send broke in the network is kept with its plan for a resend: the turn goes
 *   on, a scenario's run counts as done, nothing is failed.
 * - An open group gets no such notice (23.12.2026): the broken message goes once more by itself, and a
 *   second break fails the turn, whose failure the owner hears privately.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionAuthContext } from "../runtime/context.js";
import type { TelegramEventContext, TelegramTurnContext } from "../runtime/telegram/channel-types.js";
import type { ScheduledDeliveryMetadata } from "./agent-schedules/scheduled-session.js";
import { AppError } from "./app-error.js";

const dependencies = vi.hoisted(() => ({
  completeOfferedRun: vi.fn(),
  deliver: vi.fn(),
  failRun: vi.fn(),
  post: vi.fn(),
  sleep: vi.fn(async (_milliseconds: number) => undefined),
}));

vi.mock("node:timers/promises", () => ({ setTimeout: dependencies.sleep }));

vi.mock("./telegram-presentation-post.js", () => ({ postTelegramPresentationChunk: dependencies.post }));
vi.mock("./agent-schedules/scheduled-session.js", () => ({ isScheduledSession: () => false }));
vi.mock("./agent-schedules/agent-schedule-dispatch-repository.js", () => ({
  agentScheduleDispatchRepository: {
    completeDeliveredRun: vi.fn(),
    completeOfferedRun: dependencies.completeOfferedRun,
    failRun: dependencies.failRun,
  },
}));
vi.mock("./telegram-final-delivery.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./telegram-final-delivery.js")>(),
  deliverTelegramFinalOutput: dependencies.deliver,
}));

const { answerWorkspaceAuthorization } = await import("./answer-files/telegram-answer-files.js");
const { replyButtonTarget } = await import("./reply-buttons/reply-button-delivery.js");
const { deliverTelegramTurnAnswer, planChannelState, telegramAnswerPlan } = await import("./telegram-answer-delivery.js");
const { TelegramFinalDeliveryOffered } = await import("./telegram-final-delivery.js");
const { readAnswerResendPlan } = await import("./answer-resend/answer-resend-plan.js");
const { TELEGRAM_ANSWER_PLAN_VERSION } = await import("./telegram-answer-delivery.js");

type Chat = "private" | "family-group" | "external-group";

function current(chat: Chat): SessionAuthContext {
  if (chat === "external-group") {
    return {
      attributes: {
        familyId: "family-1", groupId: "group-9", groupType: "external", memoryScopes: ["group"], role: "external",
        telegramActorId: "303", telegramActorKind: "telegram_user", telegramChatId: "-1009", telegramChatType: "supergroup",
        telegramUserId: "303",
      },
      authenticator: "telegram",
      principalId: "telegram:303",
      principalType: "user",
    };
  }
  const group = chat === "family-group";
  return {
    attributes: {
      familyId: "family-1",
      ...(group ? { groupId: "group-1", groupType: "family_private", telegramConversationId: "c-7", telegramTimelineEntryId: "e-3" } : {}),
      memoryScopes: group ? ["group", "family"] : ["personal", "family"],
      role: "member",
      telegramChatId: group ? "-1001" : "101",
      telegramChatType: group ? "supergroup" : "private",
      telegramUserId: "101",
    },
    authenticator: "telegram",
    principalId: "user-101",
    principalType: "user",
  };
}

function turn(chat: Chat): { channel: TelegramEventContext; ctx: TelegramTurnContext } {
  const auth = current(chat);
  const chatId = String(auth.attributes.telegramChatId);
  const state = {
    botUsername: "osinara_bot",
    chatId,
    chatType: chat === "private" ? "private" as const : "supergroup" as const,
    conversationId: null,
    messageThreadId: chat === "family-group" ? 77 : null,
  };
  return {
    channel: { state, telegram: { chatId } } as unknown as TelegramEventContext,
    ctx: { session: { auth: { current: auth, initiator: auth }, id: "wrun_1", turn: { id: "turn_1" } } } as unknown as TelegramTurnContext,
  };
}

describe("telegramAnswerPlan", () => {
  it.each(["private", "family-group", "external-group"] as const)("keeps what a later delivery needs in a %s", (chat) => {
    const { channel, ctx } = turn(chat);
    const plan = telegramAnswerPlan({
      applicationSessionId: "app-1",
      channel,
      ctx,
      finishReason: "stop",
      message: "Ответ\n[[split]]\nи ещё",
      replyButtonRows: [[{ text: "Да" }]],
      replyParameters: chat === "private" ? undefined : { allow_sending_without_reply: true, message_id: 55 },
      scheduled: null,
    });
    const kept = JSON.parse(JSON.stringify(plan));

    expect(kept).toEqual(plan);
    // The resend reads the kept plan through its schema: a plan of the live turn must pass it whole.
    expect(readAnswerResendPlan(TELEGRAM_ANSWER_PLAN_VERSION, kept)).toEqual(plan);
    expect(kept.workspace).toEqual(answerWorkspaceAuthorization(ctx.session));
    expect(kept.workspace).not.toBeNull();
    expect(replyButtonTarget(kept.replyButtonAttributes, kept.target.chatId))
      .toEqual(replyButtonTarget(ctx.session.auth.current!.attributes, channel.telegram.chatId));
    expect(planChannelState(kept)).toMatchObject({
      chatId: channel.state.chatId, chatType: channel.state.chatType, messageThreadId: channel.state.messageThreadId,
    });
    expect(kept.replyParameters).toEqual(chat === "private" ? null : { allow_sending_without_reply: true, message_id: 55 });
  });

  it("records where a group answer enters the journal", () => {
    const { channel, ctx } = turn("family-group");
    const plan = telegramAnswerPlan({
      applicationSessionId: "app-1", channel, ctx, finishReason: "stop", message: "Ответ",
      replyButtonRows: null, replyParameters: undefined, scheduled: null,
    });

    expect(plan.journal).toEqual({ conversationId: "c-7", forumTopicId: null, groupId: "group-1", replyToEntryId: "e-3" });
    expect(plan.replyButtonRows).toBeNull();
    expect(plan.routeMessageThreadId).toBe(77);
  });

  it("routes replies by the turn's verified topic when the chat state has none, as the live delivery does", () => {
    const { channel, ctx } = turn("family-group");
    channel.state.messageThreadId = null;
    Object.assign(ctx.session.auth.current!.attributes, { telegramMessageThreadId: "88" });

    const plan = telegramAnswerPlan({
      applicationSessionId: "app-1", channel, ctx, finishReason: "stop", message: "Ответ",
      replyButtonRows: null, replyParameters: undefined, scheduled: null,
    });

    expect(plan.target.messageThreadId).toBeNull();
    expect(plan.routeMessageThreadId).toBe(88);
  });
});

describe("deliverTelegramTurnAnswer", () => {
  beforeEach(() => vi.clearAllMocks());

  const scheduled = {
    applicationSessionId: "app-1", familyId: "family-1", forumTopicId: null, groupId: null, messageThreadId: null,
    ownerUserId: "user-101", runId: "run-1", scheduledFor: "2026-12-07T10:00:00.000Z", scope: "personal" as const,
    telegramChatId: "101", title: "Чейнджлог",
  };

  function plan(withSchedule: boolean) {
    const { channel, ctx } = turn("private");
    return {
      channel,
      plan: telegramAnswerPlan({
        applicationSessionId: "app-1", channel, ctx, finishReason: "stop", message: "Ответ",
        replyButtonRows: null, replyParameters: undefined, scheduled: withSchedule ? scheduled : null,
      }),
    };
  }

  it("keeps the broken answer with its plan, and a scenario's run counts as done", async () => {
    const broken = new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    dependencies.deliver.mockRejectedValue(new TelegramFinalDeliveryOffered(broken));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const infoLog = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const registerRoutes = vi.fn();
    const { channel, plan: answer } = plan(true);

    await expect(deliverTelegramTurnAnswer({ channel, openGroup: false, plan: answer, registerRoutes, replyButtons: null }))
      .resolves.toEqual({ status: "offered" });

    expect(dependencies.deliver).toHaveBeenCalledWith(expect.objectContaining({
      agentTurnId: "turn_1",
      resendOffer: { deliveryInput: answer, formatVersion: 1, messageThreadId: null, telegramChatId: "101" },
    }));
    expect(dependencies.completeOfferedRun).toHaveBeenCalledWith("app-1", "wrun_1", expect.any(Date));
    expect(dependencies.failRun).not.toHaveBeenCalled();
    expect(registerRoutes).not.toHaveBeenCalled();
    expect(errorLog.mock.calls.map((call) => JSON.parse(String(call[0])))).toContainEqual(expect.objectContaining({
      causeCode: "ECONNRESET", code: "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS", agentTurnId: "turn_1",
    }));
    expect(infoLog.mock.calls.map((call) => JSON.parse(String(call[0])))).toContainEqual(
      expect.objectContaining({ code: "AGENT_ANSWER_RESEND_OFFERED", agentTurnId: "turn_1" }),
    );
    errorLog.mockRestore();
    infoLog.mockRestore();
  });

  it("still fails a scenario whose answer Telegram refused", async () => {
    const refused = new Error("Telegram sendMessage failed with HTTP 400.");
    dependencies.deliver.mockRejectedValue(refused);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { channel, plan: answer } = plan(true);

    await expect(deliverTelegramTurnAnswer({ channel, openGroup: false, plan: answer, registerRoutes: vi.fn(), replyButtons: null }))
      .rejects.toBe(refused);
    expect(dependencies.failRun).toHaveBeenCalled();
    expect(dependencies.completeOfferedRun).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });
});

describe("deliverTelegramTurnAnswer in an open group", () => {
  const CHUNK = { format: "plain", media: [], pacing: "immediate", text: "Ответ" };
  const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The barrier is not under test: it hands over one message, as it does for a short answer.
    dependencies.deliver.mockImplementation(async (input: { sendChunk: (...args: unknown[]) => Promise<unknown> }) =>
      [await input.sendChunk(CHUNK, 0, true)]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function deliver(openGroup: boolean, scheduled: ScheduledDeliveryMetadata | null = null) {
    const { channel, ctx } = turn("external-group");
    const plan = telegramAnswerPlan({
      applicationSessionId: "app-1", channel, ctx, finishReason: "tool-calls", message: "Ответ",
      replyButtonRows: null, replyParameters: undefined, scheduled,
    });
    return await deliverTelegramTurnAnswer({ channel, openGroup, plan, registerRoutes: vi.fn(), replyButtons: null });
  }

  it("sends a message whose connection broke once more, and offers nothing", async () => {
    dependencies.post.mockRejectedValueOnce(reset()).mockResolvedValueOnce({ chatType: "supergroup", messageId: "501" });

    await expect(deliver(true)).resolves.toMatchObject({ messages: [{ messageId: "501" }], status: "delivered" });
    expect(dependencies.post).toHaveBeenCalledTimes(2);
    expect(dependencies.sleep).toHaveBeenCalledExactlyOnceWith(2_000);
    expect(dependencies.deliver.mock.calls[0]![0]).not.toHaveProperty("resendOffer");
  });

  it("stops after the second break and names it for the owner", async () => {
    const second = reset();
    dependencies.post.mockRejectedValueOnce(reset()).mockRejectedValueOnce(second);

    const failure = await deliver(true).catch((error: unknown) => error);

    expect(failure).toMatchObject({ cause: second, code: "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS" });
    expect(dependencies.post).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["Telegram refused the message", new Error("Telegram sendMessage failed with HTTP 400.")],
    ["the code failed", new TypeError("Cannot read properties of undefined (reading 'text')")],
  ])("does not send again when %s", async (_case, error) => {
    dependencies.post.mockRejectedValue(error);

    await expect(deliver(true)).rejects.toBe(error);
    expect(dependencies.post).toHaveBeenCalledTimes(1);
  });

  it("repeats only the message that broke, not the ones already in the chat", async () => {
    dependencies.deliver.mockImplementation(async (input: { sendChunk: (...args: unknown[]) => Promise<unknown> }) => [
      await input.sendChunk({ ...CHUNK, text: "Первое" }, 0, false),
      await input.sendChunk({ ...CHUNK, text: "Второе" }, 1, true),
    ]);
    dependencies.post
      .mockResolvedValueOnce({ chatType: "supergroup", messageId: "501" })
      .mockRejectedValueOnce(reset())
      .mockResolvedValueOnce({ chatType: "supergroup", messageId: "502" });

    await expect(deliver(true)).resolves.toMatchObject({ status: "delivered" });
    expect(dependencies.post.mock.calls.map((call) => (call[0] as { text: string }).text)).toEqual(["Первое", "Второе", "Второе"]);
  });

  // The first send may have arrived: "nothing was sent, run it again" would double the answer.
  it.each([
    ["a rate limit", new AppError("AGENT_TELEGRAM_MESSAGE_DELIVERY_FAILED", "refused", { details: { providerStatus: 429 } })],
    ["the chat closed to the bot", new AppError("AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED", "refused", { details: { providerStatus: 403 } })],
  ])("calls the outcome unknown when the repeat after a break meets %s", async (_case, second) => {
    dependencies.post.mockRejectedValueOnce(reset()).mockRejectedValueOnce(second);

    await expect(deliver(true)).rejects.toMatchObject({ cause: second, code: "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS" });
  });

  it("keeps Telegram's refusal of the message itself: it was not accepted the first time either", async () => {
    const refused = new AppError("AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED", "refused", { details: { providerStatus: 400 } });
    dependencies.post.mockRejectedValueOnce(reset()).mockRejectedValueOnce(refused);

    await expect(deliver(true)).rejects.toBe(refused);
  });

  it("ends a scenario whose answer broke twice as failed, once and with an unknown outcome", async () => {
    dependencies.post.mockRejectedValue(reset());
    await expect(deliver(true, {
      applicationSessionId: "app-1", familyId: "family-1", forumTopicId: null, groupId: "group-9", messageThreadId: null,
      ownerUserId: null, runId: "run-1", scheduledFor: "2026-12-23T10:00:00.000Z", scope: "group", telegramChatId: "-1009", title: "Дайджест",
    })).rejects.toMatchObject({ code: "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS" });

    expect(dependencies.failRun).toHaveBeenCalledExactlyOnceWith("app-1", "wrun_1", "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS", expect.any(Date));
    expect(dependencies.completeOfferedRun).not.toHaveBeenCalled();
  });

  it("never repeats by itself outside an open group", async () => {
    const broken = reset();
    dependencies.post.mockRejectedValue(broken);

    await expect(deliver(false)).rejects.toBe(broken);
    expect(dependencies.post).toHaveBeenCalledTimes(1);
    expect(dependencies.deliver.mock.calls[0]![0]).toHaveProperty("resendOffer");
  });
});
