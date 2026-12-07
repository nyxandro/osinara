/**
 * Sending a kept answer again (#589).
 *
 * Constructs covered:
 * - The answer goes through the turn's own delivery under the press's key, never keeping a new offer,
 *   and its receipts follow: the scenario's receipt, the journals, the routes.
 * - Telegram's refusal, an unclear send and an internal failure are told apart.
 * - A conversation session erased meanwhile does not stop the answer; only its links are left out.
 * - A failed receipt after the answer went does not make the resend look failed.
 * - A press is honoured only while the chat and the rights the answer was made with are still current.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../app-error.js";
import type { TelegramAnswerPlan } from "../telegram-answer-delivery.js";

const dependencies = vi.hoisted(() => ({
  findGroup: vi.fn(),
  findIdentity: vi.fn(),
  recordDelivered: vi.fn(),
  recordProactiveDelivery: vi.fn(),
  registerRoutes: vi.fn(),
  send: vi.fn(),
}));

vi.mock("../telegram-answer-delivery.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../telegram-answer-delivery.js")>(),
  planReplyButtons: () => null,
  recordTelegramAnswerDelivered: dependencies.recordDelivered,
  sendTelegramAnswer: dependencies.send,
}));
vi.mock("../proactive-deliveries/proactive-delivery-repository.js", () => ({
  recordProactiveDelivery: dependencies.recordProactiveDelivery,
}));
vi.mock("../sessions/session-context.js", () => ({ registerTelegramMessageRoutes: dependencies.registerRoutes }));
vi.mock("../database.js", () => ({ database: () => ({ query: vi.fn() }) }));
vi.mock("../telegram-repository.js", () => ({
  telegramRepository: { findGroup: dependencies.findGroup, findIdentity: dependencies.findIdentity },
}));

const { createAnswerResender, hasAnswerResendAccess } = await import("./answer-resend-send.js");

const plan: TelegramAnswerPlan = {
  agentSessionId: "wrun_1",
  agentTurnId: "turn_1",
  applicationSessionId: "app-1",
  finishReason: "stop",
  journal: { conversationId: null, forumTopicId: null, groupId: null, replyToEntryId: null },
  message: "Сводка\n[[split]]\nещё",
  replyButtonAttributes: null,
  replyButtonRows: null,
  replyParameters: null,
  routeMessageThreadId: null,
  scheduled: {
    applicationSessionId: "app-1", familyId: "family-1", forumTopicId: null, groupId: null, messageThreadId: null,
    ownerUserId: "user-1", runId: "run-1", scheduledFor: "2026-12-07T10:00:00.000Z", scope: "personal",
    telegramChatId: "101", title: "Сводка",
  },
  scheduledSession: false,
  target: { botUsername: "osinara_bot", chatId: "101", chatType: "private", messageThreadId: null },
  workspace: null,
};

const channel = { state: {}, telegram: {} };
const liveSession = vi.fn();
const resend = createAnswerResender({ channelFor: () => channel as never, liveSession });

describe("answer resend", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    liveSession.mockResolvedValue("app-1");
    dependencies.send.mockResolvedValue([{ chatType: "private", messageId: "905" }]);
  });

  it("sends under the press's key without keeping a new offer, and records the receipts", async () => {
    expect(await resend(plan, "turn_1/resend/7001")).toEqual({ status: "resent" });

    expect(dependencies.send).toHaveBeenCalledWith(expect.objectContaining({
      applicationSessionId: "app-1", channel, deliveryTurnId: "turn_1/resend/7001", keepForResend: false, plan,
    }));
    const recorded = dependencies.recordDelivered.mock.calls[0]![0];
    expect(recorded).toMatchObject({ applicationSessionId: "app-1", plan, sent: [{ messageId: "905" }] });
    await recorded.recordScheduled(plan.scheduled, "905", new Date("2026-12-07T11:00:00Z"));
    expect(dependencies.recordProactiveDelivery).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      content: "Сводка\n\nещё", sourceId: "run-1", sourceKind: "agent_schedule", telegramMessageId: "905",
    }));
    await recorded.registerRoutes(["905"]);
    expect(dependencies.registerRoutes).toHaveBeenCalledWith({ applicationSessionId: "app-1", chatId: "101", messageIds: ["905"] });
  });

  it("routes replies to the resent answer by the topic the live delivery would use", async () => {
    await resend({ ...plan, routeMessageThreadId: 88 }, "turn_1/resend/7001");

    await dependencies.recordDelivered.mock.calls[0]![0].registerRoutes(["905"]);
    expect(dependencies.registerRoutes).toHaveBeenCalledWith({ applicationSessionId: "app-1", chatId: "101", messageIds: ["905"], messageThreadId: 88 });
  });

  it("still sends when the conversation session is gone, leaving out what needs it", async () => {
    liveSession.mockResolvedValue(null);

    expect(await resend(plan, "turn_1/resend/7001")).toEqual({ status: "resent" });

    expect(dependencies.send).toHaveBeenCalledWith(expect.objectContaining({ applicationSessionId: null }));
    const recorded = dependencies.recordDelivered.mock.calls[0]![0];
    expect(recorded.applicationSessionId).toBeNull();
    await recorded.registerRoutes(["905"]);
    expect(dependencies.registerRoutes).not.toHaveBeenCalled();
  });

  it("counts the answer as resent when only its receipt failed", async () => {
    dependencies.recordDelivered.mockRejectedValue(new Error("journal unavailable"));

    expect(await resend(plan, "turn_1/resend/7001")).toEqual({ status: "resent" });
  });

  it.each([
    ["refused", new AppError("AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED", "Telegram не принял сообщение", { details: { providerStatus: 400 } })],
    ["unclear", new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) })],
    ["unclear", new AppError("AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS", "Доставка ответа Telegram уже начиналась")],
    ["refused", new AppError("AGENT_TELEGRAM_MESSAGE_DELIVERY_FAILED", "Telegram не принял обычное сообщение", { details: { providerStatus: 403 } })],
    ["refused", new AppError("AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED", "Боту запретили писать", { details: { providerStatus: 403 } })],
    ["failed", new AppError("AGENT_TELEGRAM_MESSAGE_DELIVERY_FAILED", "Telegram ограничил отправку", { details: { providerStatus: 429 } })],
    ["failed", new AppError("AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED", "Telegram ограничил отправку", { details: { providerStatus: 429 } })],
    ["failed", new Error("Telegram sendMessage failed with HTTP 500.")],
    ["failed", new TypeError("Cannot read properties of undefined")],
  ])("reports %s for %s", async (status, error) => {
    dependencies.send.mockRejectedValue(error);

    expect(await resend(plan, "turn_1/resend/7001")).toEqual({ status });
    expect(dependencies.recordDelivered).not.toHaveBeenCalled();
  });
});

describe("access to a resend", () => {
  const identity = { familyId: "family-1", role: "member", userId: "user-1" };
  const privatePlan = { ...plan, workspace: {
    familyId: "family-1", groupId: null, groupType: null, role: "member" as const, telegramChatType: "private" as const, userId: "user-1",
  } };
  const groupPlan = { ...plan, workspace: {
    familyId: "family-1", groupId: "group-9", groupType: "external" as const, role: "external" as const, telegramChatType: "supergroup" as const, userId: null,
  } };
  const person = { id: "101", isBot: false };
  const privateChat = { id: "101", type: "private" as const };
  const groupChat = { id: "-1009", type: "supergroup" as const };

  beforeEach(() => vi.clearAllMocks());

  it("lets the chat's own person ask while their family and role are what the answer was made with", async () => {
    dependencies.findIdentity.mockResolvedValue(identity);
    expect(await hasAnswerResendAccess(privatePlan, person, privateChat)).toBe(true);
  });

  it.each([
    ["someone else pressed in the private chat", { ...person, id: "202" }, identity],
    ["the person lost access", person, null],
    ["the person's role changed", person, { ...identity, role: "owner" }],
    ["the person moved to another family", person, { ...identity, familyId: "family-2" }],
  ])("refuses when %s", async (_name, presser, current) => {
    dependencies.findIdentity.mockResolvedValue(current);
    expect(await hasAnswerResendAccess(privatePlan, presser, privateChat)).toBe(false);
  });

  it("lets anyone in a connected group ask, while it is the same group of the same family and kind", async () => {
    dependencies.findGroup.mockResolvedValue({ familyId: "family-1", groupId: "group-9", type: "external" });
    expect(await hasAnswerResendAccess(groupPlan, { id: "303", isBot: false }, groupChat)).toBe(true);
    expect(dependencies.findGroup).toHaveBeenCalledWith("-1009", "supergroup");
  });

  it.each([
    ["the group was disconnected", null],
    ["the chat became another group", { familyId: "family-1", groupId: "group-10", type: "external" }],
    ["the group changed its kind", { familyId: "family-1", groupId: "group-9", type: "family_private" }],
  ])("refuses in a group when %s", async (_name, group) => {
    dependencies.findGroup.mockResolvedValue(group);
    expect(await hasAnswerResendAccess(groupPlan, { id: "303", isBot: false }, groupChat)).toBe(false);
  });
});
