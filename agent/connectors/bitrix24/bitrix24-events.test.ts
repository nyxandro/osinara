/**
 * The minute task that reads the bot's events.
 *
 * Constructs covered:
 * - The bot added to a chat makes the chat known by its name; a message moves only the chat's last message number,
 *   in any order and with repeats; private dialogues, other events and broken events change nothing.
 * - Pages are read on from the offset Bitrix gives until it has no more, within the cycle's bound.
 * - Bitrix's refusal is kept for `status` and ends the cycle normally; a failure of ours propagates.
 */
import { randomBytes } from "node:crypto";

import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { sealConnectorSecret } from "../host/secrets.js";
import { AppError } from "../host/tools.js";
import type { Bitrix24Event } from "./bitrix24-client.js";
import { createBitrix24Events, readEventPage } from "./bitrix24-events.js";
import type { Bitrix24Connection } from "./bitrix24-repository.js";

const KEY_VARIABLE = "INTEGRATION_TOKEN_ENCRYPTION_KEY";
const savedKey = process.env[KEY_VARIABLE];

const joined = (eventId: number, dialogId: string, name: string): Bitrix24Event => ({
  data: { chat: { dialogId, name }, dialogId }, eventId, type: "ONIMBOTV2JOINCHAT",
});
const message = (eventId: number, dialogId: string, id: number, name = "Проект"): Bitrix24Event => ({
  data: { chat: { dialogId, name }, message: { id, text: "секрет компании" } }, eventId, type: "ONIMBOTV2MESSAGEADD",
});

function connection(): Bitrix24Connection {
  return {
    botCode: "osinara",
    botId: 456,
    botToken: sealConnectorSecret("bitrix24", "a".repeat(40)),
    botType: "supervisor",
    eventOffset: 10,
    familyId: "family-1",
    id: "connection-1",
    lastPollAt: null,
    lastPollErrorCode: null,
    portalHost: "example.bitrix24.ru",
    status: "active",
    webhookMessage: "42:7",
    webhookToken: sealConnectorSecret("bitrix24", "webhooksecret0123"),
    webhookUserId: 1,
  };
}

function setup() {
  const repository = {
    activeConnections: vi.fn(async () => [connection()]),
    applyEvents: vi.fn(async (): Promise<boolean> => true),
    recordPollFailure: vi.fn(async () => undefined),
  };
  const client = { events: vi.fn(async (): Promise<{ events: Bitrix24Event[]; hasMore: boolean; nextOffset: number }> => ({ events: [], hasMore: false, nextOffset: 10 })) };
  const task = createBitrix24Events({ client, now: () => new Date("2026-12-08T10:00:00Z"), repository });
  return { client, repository, task };
}

describe("bitrix24 events", () => {
  beforeAll(() => {
    process.env[KEY_VARIABLE] = randomBytes(32).toString("base64");
  });
  afterAll(() => {
    if (savedKey === undefined) delete process.env[KEY_VARIABLE];
    else process.env[KEY_VARIABLE] = savedKey;
  });

  it("knows a chat by its name once the bot is added and keeps no message text", () => {
    const changes = readEventPage([
      joined(1, "chat12", "Проект"),
      message(2, "chat12", 900),
      message(3, "15", 901),
      { data: {}, eventId: 4, type: "ONIMBOTV2REACTIONCHANGE" },
      { data: { chat: {} }, eventId: 5, type: "ONIMBOTV2JOINCHAT" },
    ]);

    expect(changes).toEqual({
      joined: [{ dialogId: "chat12", title: "Проект" }],
      messages: [{ dialogId: "chat12", lastMessageId: 900, title: "Проект" }],
    });
    expect(JSON.stringify(changes)).not.toContain("секрет");
  });

  it("moves a chat's last message to the highest number, whatever the order and repeats", () => {
    const chat = fc.constantFrom("chat1", "chat2", "chat3");
    fc.assert(fc.property(fc.array(fc.tuple(chat, fc.integer({ max: 1_000_000, min: 1 })), { minLength: 1, maxLength: 30 }), (sent) => {
      const events = sent.map(([dialogId, id], index) => message(index + 1, dialogId, id));
      const shuffled = [...events, ...events.slice(0, 3)].reverse();

      const highest = new Map<string, number>();
      for (const [dialogId, id] of sent) highest.set(dialogId, Math.max(highest.get(dialogId) ?? 0, id));
      const read = (page: Bitrix24Event[]) => new Map(readEventPage(page).messages.map((entry) => [entry.dialogId, entry.lastMessageId]));

      expect(read(events)).toEqual(highest);
      expect(read(shuffled)).toEqual(highest);
    }));
  });

  it("reads on from the offset Bitrix gives until it has no more", async () => {
    const { client, repository, task } = setup();
    client.events
      .mockResolvedValueOnce({ events: [joined(10, "chat12", "Проект")], hasMore: true, nextOffset: 11 })
      .mockResolvedValueOnce({ events: [message(11, "chat12", 900)], hasMore: false, nextOffset: 12 });

    await expect(task.run()).resolves.toEqual({ connections: 1 });

    expect(client.events.mock.calls.map((call) => (call as unknown[])[2])).toEqual([{ limit: 100, offset: 10 }, { limit: 100, offset: 11 }]);
    expect(repository.applyEvents).toHaveBeenNthCalledWith(1, "connection-1", expect.objectContaining({ nextOffset: 11 }));
    expect(repository.applyEvents).toHaveBeenNthCalledWith(2, "connection-1", expect.objectContaining({ nextOffset: 12 }));
  });

  it("stops at the cycle's bound and when the connection is gone", async () => {
    const endless = setup();
    endless.client.events.mockImplementation(async () => ({ events: [], hasMore: true, nextOffset: 10 }));
    await endless.task.run();
    expect(endless.client.events).toHaveBeenCalledTimes(10);

    const gone = setup();
    gone.client.events.mockResolvedValue({ events: [], hasMore: true, nextOffset: 11 });
    gone.repository.applyEvents.mockResolvedValueOnce(false);
    await gone.task.run();
    expect(gone.client.events).toHaveBeenCalledTimes(1);
  });

  it("keeps Bitrix's refusal for status and ends the cycle normally", async () => {
    const { client, repository, task } = setup();
    client.events.mockRejectedValueOnce(new AppError("AGENT_BITRIX24_WEBHOOK_INVALID", "Битрикс24 не принял вебхук."));

    await expect(task.run()).resolves.toEqual({ connections: 1 });
    expect(repository.recordPollFailure).toHaveBeenCalledWith("connection-1", "AGENT_BITRIX24_WEBHOOK_INVALID");
    expect(repository.applyEvents).not.toHaveBeenCalled();
  });

  it("lets a failure of ours stop the cycle without a heartbeat", async () => {
    const { client, repository, task } = setup();
    client.events.mockResolvedValueOnce({ events: [joined(10, "chat12", "Проект")], hasMore: false, nextOffset: 11 });
    repository.applyEvents.mockRejectedValueOnce(new Error("connection terminated"));

    await expect(task.run()).rejects.toThrow("connection terminated");
    expect(repository.recordPollFailure).not.toHaveBeenCalled();
  });

  it("does nothing without connections", async () => {
    const { client, repository, task } = setup();
    repository.activeConnections.mockResolvedValueOnce([]);

    await expect(task.run()).resolves.toEqual({ connections: 0 });
    expect(client.events).not.toHaveBeenCalled();
  });
});
