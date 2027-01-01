/**
 * A connector's messages to people, delivered and recorded by the core.
 *
 * Constructs covered:
 * - Each recipient gets the words and the message is recorded for the model's history.
 * - A button is pressed by its addressee; when Telegram refuses the message with the button, the words go
 *   out without it, and a button that cannot be prepared does not stop the words.
 * - A failed delivery is logged with the connector's name and the next recipient still gets the message;
 *   nothing is retried.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createConnectorNotices, type ConnectorNoticeDependencies } from "./connector-notices.js";
import type { ProactiveDeliverySourceKind } from "./proactive-delivery-context.js";

// A connector declares its own kinds; the test stands in for one.
const FIXTURE_KIND = "fixture_notice" as ProactiveDeliverySourceKind;

const NOW = new Date("2027-02-03T09:00:00Z");
const PRIVATE = { addresseeTelegramUserId: "111", chatId: "111", chatType: "private" as const, groupId: null, ownerUserId: "user-1" };
const GROUP_A = { addresseeTelegramUserId: "111", chatId: "-1001", chatType: "supergroup" as const, groupId: "group-1", ownerUserId: null };
const GROUP_B = { ...GROUP_A, chatId: "-1002", groupId: "group-2" };

function setup(options: { activationFails?: boolean; failChat?: string; recordFails?: boolean; refuseRich?: number; stageFails?: boolean } = {}) {
  const sent: Array<{ body: Record<string, unknown>; method: string }> = [];
  const recorded: Array<Record<string, unknown>> = [];
  const staged: unknown[] = [];
  const activated: string[] = [];
  const discarded: string[] = [];
  const dependencies: ConnectorNoticeDependencies = {
    buttons: {
      async activate(id, messageId) {
        if (options.activationFails) throw new Error("database down");
        activated.push(`${id}:${messageId}`);
      },
      async discard(id) {
        discarded.push(id);
      },
      async stage(input) {
        if (options.stageFails) throw new Error("database down");
        staged.push(input);
        return { id: "set-1", markdown: `${input.messageText}\n\n<tg-button-row>…</tg-button-row>` };
      },
    },
    async recordDelivery(delivery) {
      if (options.recordFails) throw new Error("database down");
      recorded.push(delivery as unknown as Record<string, unknown>);
    },
    async send(method, body) {
      sent.push({ body, method });
      if (body.chat_id === options.failChat) throw new Error("network down");
      if (options.refuseRich !== undefined && method === "sendRichMessage") {
        return { body: { description: "refused" }, ok: false, status: options.refuseRich };
      }
      return { body: { result: { message_id: 500 + sent.length } }, ok: true, status: 200 };
    },
  };
  return { activated, discarded, notices: createConnectorNotices(dependencies), recorded, sent, staged };
}

const NOTICE = {
  connector: "fixture",
  familyId: "family-1",
  kind: FIXTURE_KIND,
  now: NOW,
  scope: "family" as const,
  sourceId: "workspace-1",
  text: "Связь с порталом потеряна. Код: FIXTURE_ACCESS_LOST",
  title: "Тестовое подключение",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("connector notices", () => {
  it("delivers the words to each recipient and records each message", async () => {
    const run = setup();
    await expect(run.notices.deliver({ ...NOTICE, recipients: [GROUP_A, GROUP_B] })).resolves.toEqual({ delivered: 2, failed: 0 });
    expect(run.sent).toEqual([
      { body: { chat_id: "-1001", text: NOTICE.text }, method: "sendMessage" },
      { body: { chat_id: "-1002", text: NOTICE.text }, method: "sendMessage" },
    ]);
    expect(run.recorded).toEqual([
      expect.objectContaining({ content: NOTICE.text, groupId: "group-1", sourceKind: FIXTURE_KIND, telegramMessageId: "501", title: "Тестовое подключение" }),
      expect.objectContaining({ groupId: "group-2", telegramChatId: "-1002", telegramMessageId: "502" }),
    ]);
  });

  it("speaks and records in the topic the words belong to (#637)", async () => {
    const run = setup();
    await run.notices.deliver({ ...NOTICE, messageThreadId: "7", recipients: [GROUP_A] });
    await run.notices.deliver({ ...NOTICE, buttons: ["Вернуть"], messageThreadId: "7", recipients: [GROUP_A] });
    expect(run.sent.map(({ body }) => body.message_thread_id)).toEqual([7, 7]);
    expect(run.recorded.map((delivery) => delivery.messageThreadId)).toEqual(["7", "7"]);
  });

  it("offers a button pressed by its addressee", async () => {
    const run = setup();
    await run.notices.deliver({ ...NOTICE, buttons: ["Вернуть"], recipients: [PRIVATE], scope: "personal" });
    expect(run.staged).toEqual([expect.objectContaining({ addresseeTelegramUserId: "111", buttons: [[{ text: "Вернуть" }]], telegramChatType: "private" })]);
    expect(run.sent[0]!.method).toBe("sendRichMessage");
    expect(run.activated).toEqual(["set-1:501"]);
    expect(run.recorded).toEqual([expect.objectContaining({ ownerUserId: "user-1", scope: "personal" })]);
  });

  it("sends the words without the button when Telegram refuses the message with it", async () => {
    const run = setup({ refuseRich: 400 });
    await expect(run.notices.deliver({ ...NOTICE, buttons: ["Вернуть"], recipients: [GROUP_A] })).resolves.toEqual({ delivered: 1, failed: 0 });
    expect(run.discarded).toEqual(["set-1"]);
    expect(run.sent.map((entry) => entry.method)).toEqual(["sendRichMessage", "sendMessage"]);
  });

  it("sends the words when the button cannot be prepared or the chat's type is unknown", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = setup({ stageFails: true });
    await run.notices.deliver({ ...NOTICE, buttons: ["Вернуть"], recipients: [GROUP_A, { ...GROUP_B, chatType: null }] });
    expect(run.sent.map((entry) => entry.method)).toEqual(["sendMessage", "sendMessage"]);
    const codes = error.mock.calls.map((call) => JSON.parse(String(call[0])).code);
    expect(codes).toEqual(["AGENT_CONNECTOR_NOTICE_BUTTON_FAILED", "AGENT_CONNECTOR_NOTICE_BUTTON_UNAVAILABLE"]);
  });

  it("logs a failed recipient once with the connector's name and still delivers to the next", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = setup({ failChat: "-1001" });
    await expect(run.notices.deliver({ ...NOTICE, recipients: [GROUP_A, GROUP_B] })).resolves.toEqual({ delivered: 1, failed: 1 });
    expect(run.sent).toHaveLength(2);
    expect(run.recorded).toEqual([expect.objectContaining({ groupId: "group-2" })]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(error.mock.calls[0]![0]))).toMatchObject({
      code: "AGENT_CONNECTOR_NOTICE_FAILED", connector: "fixture", groupId: "group-1", kind: FIXTURE_KIND,
    });
  });

  it("counts a message the person has as delivered even when its record failed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = setup({ recordFails: true });
    await expect(run.notices.deliver({ ...NOTICE, recipients: [PRIVATE] })).resolves.toEqual({ delivered: 1, failed: 0 });
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("counts a message as delivered when only its buttons could not be activated", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = setup({ activationFails: true });
    await expect(run.notices.deliver({ ...NOTICE, buttons: ["Начать"], recipients: [PRIVATE] })).resolves.toEqual({ delivered: 1, failed: 0 });
    expect(run.recorded).toHaveLength(1);
    expect(String(error.mock.calls[0]![0])).toContain("AGENT_CONNECTOR_NOTICE_ACTIVATION_FAILED");
  });

  it("marks buttons that wait for a tap", async () => {
    const run = setup();
    await run.notices.deliver({ ...NOTICE, buttons: ["Начать"], buttonsStay: true, recipients: [PRIVATE] });
    expect(run.staged).toEqual([expect.objectContaining({ buttons: [[{ stay: true, text: "Начать" }]] })]);
  });

  it("counts a refused plain message as failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = setup({ refuseRich: 403 });
    await expect(run.notices.deliver({ ...NOTICE, buttons: ["Вернуть"], recipients: [GROUP_A] })).resolves.toEqual({ delivered: 0, failed: 1 });
    expect(run.recorded).toEqual([]);
  });
});
