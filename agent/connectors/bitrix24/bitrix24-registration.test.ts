/**
 * Connecting the family's portal.
 *
 * Constructs covered:
 * - A webhook with only `imbot` registers a supervisor bot whose token was stored before the call.
 * - A second delivery of the same message changes nothing and calls nobody.
 * - A wider or a refused webhook keeps nothing; a silent portal keeps the webhook for a retry with the same token.
 * - A webhook refused at registration is marked, and a retry asks for a new one; so is a bot code another application holds.
 * - A new webhook replaces a working connection only once the bot answers to it; an unchecked one never does.
 * - Disconnecting removes everything here even when Bitrix keeps the bot, and says so; an unconfirmed bot is unknown.
 * - Anything but Bitrix's answer is a defect and propagates.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { sealConnectorSecret, openConnectorSecret } from "../host/secrets.js";
import { AppError } from "../host/tools.js";
import { createBitrix24Registration } from "./bitrix24-registration.js";
import type { Bitrix24Connection } from "./bitrix24-repository.js";

const KEY_VARIABLE = "INTEGRATION_TOKEN_ENCRYPTION_KEY";
const savedKey = process.env[KEY_VARIABLE];
const WEBHOOK = { host: "example.bitrix24.ru", token: "webhooksecret0123", userId: 1 };
const FAMILY = "family-1";

function bitrixError(code: string): AppError {
  return new AppError(code, "Битрикс24 ответил отказом.", { isExpectedRefusal: true });
}

function setup(options: { chatsToReAdd?: string[] } = {}) {
  let row: Bitrix24Connection | null = null;
  const repository = {
    beginRegistration: vi.fn(async (_tx: unknown, input: {
      createdBy: string; familyId: string; portalHost: string; webhookMessage: string; webhookToken: string; webhookUserId: number;
    }) => {
      const renewed = row !== null && row.portalHost === input.portalHost;
      const replacedPortal = row !== null && !renewed ? row.portalHost : null;
      row = {
        botCode: "osinara",
        botId: renewed ? row!.botId : null,
        botToken: renewed ? row!.botToken : sealConnectorSecret("bitrix24", randomBytes(20).toString("hex")),
        botType: "supervisor",
        eventOffset: 0,
        familyId: input.familyId,
        id: renewed ? row!.id : `connection-${input.webhookMessage}`,
        lastPollAt: null,
        lastPollErrorCode: null,
        portalHost: input.portalHost,
        status: "registering",
        webhookMessage: input.webhookMessage,
        webhookToken: sealConnectorSecret("bitrix24", input.webhookToken),
        webhookUserId: input.webhookUserId,
      };
      return { connection: row, renewed, replacedPortal };
    }),
    completeRegistration: vi.fn(async (_tx: unknown, input: { botId: number; connectionId: string }) => {
      row = { ...row!, botId: input.botId, status: "active" };
      return { chatsToReAdd: options.chatsToReAdd ?? [], connection: row };
    }),
    connection: vi.fn(async () => row),
    markRejected: vi.fn(async () => {
      row = { ...row!, status: "rejected" };
    }),
    remove: vi.fn(async () => {
      row = null;
    }),
  };
  const client = {
    registerBot: vi.fn(async (): Promise<{ botId: number }> => ({ botId: 456 })),
    scopes: vi.fn(async (): Promise<string[]> => ["imbot"]),
    unregisterBot: vi.fn(async (): Promise<void> => undefined),
  };
  const registration = createBitrix24Registration({
    client,
    locked: async (_familyId, work) => await work({} as never),
    repository: repository as never,
  });
  return { client, registration, repository, row: () => row };
}

const accept = (registration: ReturnType<typeof setup>["registration"], messageKey = "42:7", webhook = WEBHOOK) =>
  registration.accept({ createdBy: "owner-1", familyId: FAMILY, messageKey, webhook });

describe("bitrix24 registration", () => {
  beforeAll(() => {
    process.env[KEY_VARIABLE] = randomBytes(32).toString("base64");
  });
  afterAll(() => {
    if (savedKey === undefined) delete process.env[KEY_VARIABLE];
    else process.env[KEY_VARIABLE] = savedKey;
  });

  it("registers a supervisor bot with the token stored before the call", async () => {
    const { client, registration, row } = setup();
    client.registerBot.mockImplementation(async () => {
      // The token Bitrix receives is already kept: a lost answer is repeated with it.
      expect(row()).toMatchObject({ status: "registering" });
      return { botId: 456 };
    });

    await expect(accept(registration)).resolves.toEqual({
      chatsToReAdd: [], kind: "connected", portal: "example.bitrix24.ru", renewed: false, replacedPortal: null,
    });

    expect(client.registerBot).toHaveBeenCalledWith(WEBHOOK, {
      code: "osinara", name: "Осинара", token: openConnectorSecret("bitrix24", row()!.botToken), type: "supervisor",
    });
    expect(row()).toMatchObject({ botId: 456, status: "active", webhookMessage: "42:7" });
  });

  it("changes nothing on a second delivery of the same message", async () => {
    const { client, registration } = setup();
    await accept(registration);
    client.scopes.mockClear();
    client.registerBot.mockClear();

    await expect(accept(registration)).resolves.toEqual({ kind: "repeat" });
    expect(client.scopes).not.toHaveBeenCalled();
    expect(client.registerBot).not.toHaveBeenCalled();
  });

  it("keeps nothing of a webhook with more rights than imbot or without it", async () => {
    const { client, registration, repository } = setup();
    client.scopes.mockResolvedValueOnce(["imbot", "crm"]).mockResolvedValueOnce(["user"]);

    await expect(accept(registration)).resolves.toMatchObject({ error: { code: "AGENT_BITRIX24_WEBHOOK_SCOPE_TOO_WIDE" }, kind: "refused" });
    await expect(accept(registration, "42:8")).resolves.toMatchObject({ error: { code: "AGENT_BITRIX24_WEBHOOK_INVALID" }, kind: "refused" });
    expect(repository.beginRegistration).not.toHaveBeenCalled();
    expect(client.registerBot).not.toHaveBeenCalled();
  });

  it("keeps nothing of a webhook Bitrix refuses", async () => {
    const { client, registration, row } = setup();
    client.scopes.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_WEBHOOK_INVALID"));

    await expect(accept(registration)).resolves.toMatchObject({ kind: "refused" });
    expect(row()).toBeNull();
  });

  it("keeps the webhook of a silent portal and registers on retry with the same bot token", async () => {
    const { client, registration, row } = setup();
    client.scopes.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_PORTAL_UNAVAILABLE"));

    await expect(accept(registration)).resolves.toMatchObject({ error: { code: "AGENT_BITRIX24_PORTAL_UNAVAILABLE" }, kind: "pending" });
    expect(row()).toMatchObject({ botId: null, status: "registering" });
    const token = openConnectorSecret("bitrix24", row()!.botToken);

    client.registerBot.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_RATE_LIMITED"));
    await expect(registration.retry(FAMILY)).resolves.toMatchObject({ kind: "pending" });
    await expect(registration.retry(FAMILY)).resolves.toMatchObject({ kind: "connected", portal: "example.bitrix24.ru" });

    expect(client.registerBot).toHaveBeenLastCalledWith(WEBHOOK, expect.objectContaining({ token }));
    await expect(registration.retry(FAMILY)).resolves.toEqual({ kind: "active", portal: "example.bitrix24.ru" });
  });

  it("keeps a working connection untouched when the portal does not answer the check of a new webhook", async () => {
    const { client, registration, repository, row } = setup();
    await accept(registration);
    client.scopes.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_PORTAL_UNAVAILABLE"));

    // An unchecked webhook may carry more rights than imbot: it must not replace the one that works.
    await expect(accept(registration, "42:9", { ...WEBHOOK, token: "otherwebhook0123" })).resolves.toMatchObject({
      activePortal: "example.bitrix24.ru", error: { code: "AGENT_BITRIX24_PORTAL_UNAVAILABLE" }, kind: "kept",
    });
    expect(repository.beginRegistration).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({ botId: 456, status: "active", webhookMessage: "42:7" });
    expect(openConnectorSecret("bitrix24", row()!.webhookToken)).toBe(WEBHOOK.token);
  });

  it("renews the webhook of a working portal only once the bot answers to it", async () => {
    const { client, registration, row } = setup();
    await accept(registration);
    const botToken = openConnectorSecret("bitrix24", row()!.botToken);
    const renewal = { ...WEBHOOK, token: "otherwebhook0123", userId: 7 };

    for (const code of ["AGENT_BITRIX24_PORTAL_UNAVAILABLE", "AGENT_BITRIX24_BOT_CODE_TAKEN"]) {
      client.registerBot.mockRejectedValueOnce(bitrixError(code));
      await expect(accept(registration, `42:${code.length}`, renewal)).resolves.toMatchObject({
        activePortal: "example.bitrix24.ru", error: { code }, kind: "kept",
      });
      expect(row()).toMatchObject({ botId: 456, status: "active", webhookMessage: "42:7" });
      expect(openConnectorSecret("bitrix24", row()!.webhookToken)).toBe(WEBHOOK.token);
    }

    client.registerBot.mockImplementationOnce(async () => {
      // The bot is asked with the new webhook and the stored token while the old webhook still works.
      expect(openConnectorSecret("bitrix24", row()!.webhookToken)).toBe(WEBHOOK.token);
      return { botId: 456 };
    });
    await expect(accept(registration, "42:20", renewal)).resolves.toEqual({
      chatsToReAdd: [], kind: "connected", portal: "example.bitrix24.ru", renewed: true, replacedPortal: null,
    });
    expect(client.registerBot).toHaveBeenLastCalledWith(renewal, expect.objectContaining({ token: botToken }));
    expect(row()).toMatchObject({ botId: 456, status: "active", webhookMessage: "42:20", webhookUserId: 7 });
    expect(openConnectorSecret("bitrix24", row()!.webhookToken)).toBe("otherwebhook0123");
  });

  it("replaces a webhook that never worked even when the portal does not answer its check", async () => {
    const { client, registration, row } = setup();
    client.registerBot.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_WEBHOOK_INVALID"));
    await accept(registration);
    expect(row()).toMatchObject({ status: "rejected" });
    client.scopes.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_PORTAL_UNAVAILABLE"));

    await expect(accept(registration, "42:9", { ...WEBHOOK, token: "otherwebhook0123" })).resolves.toMatchObject({ kind: "pending" });
    expect(row()).toMatchObject({ status: "registering", webhookMessage: "42:9" });
  });

  it("marks a webhook whose bot code another application holds, instead of waiting for the portal", async () => {
    const { client, registration, row } = setup();
    client.registerBot.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_BOT_CODE_TAKEN"));

    await expect(accept(registration)).resolves.toMatchObject({ error: { code: "AGENT_BITRIX24_BOT_CODE_TAKEN" }, kind: "refused" });
    expect(row()).toMatchObject({ status: "rejected" });
  });

  it("marks a webhook refused at registration and asks for a new one", async () => {
    const { client, registration, row } = setup();
    client.registerBot.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_WEBHOOK_INVALID"));

    await expect(accept(registration)).resolves.toMatchObject({ kind: "refused" });
    expect(row()).toMatchObject({ status: "rejected" });
    await expect(registration.retry(FAMILY)).resolves.toEqual({ kind: "webhook_needed", portal: "example.bitrix24.ru" });
  });

  it("names the chats that need the bot when Bitrix makes a new one", async () => {
    const { registration } = setup({ chatsToReAdd: ["Проект"] });

    await expect(accept(registration)).resolves.toMatchObject({ chatsToReAdd: ["Проект"], kind: "connected" });
  });

  it("propagates a failure that is not Bitrix's answer", async () => {
    const { client, registration, row } = setup();
    client.scopes.mockRejectedValueOnce(new TypeError("cannot read properties of undefined"));

    await expect(accept(registration)).rejects.toThrow(TypeError);
    expect(row()).toBeNull();
  });

  it("removes everything on disconnect and says when Bitrix kept the bot", async () => {
    const kept = setup();
    await accept(kept.registration);
    kept.client.unregisterBot.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_WEBHOOK_INVALID"));
    await expect(kept.registration.disconnect(FAMILY)).resolves.toMatchObject({
      botLeft: { code: "AGENT_BITRIX24_WEBHOOK_INVALID" }, portal: "example.bitrix24.ru",
    });
    expect(kept.row()).toBeNull();

    // A bot that answers to another key is still on the portal: its removal is not confirmed.
    const foreign = setup();
    await accept(foreign.registration);
    foreign.client.unregisterBot.mockRejectedValueOnce(new AppError("AGENT_BITRIX24_BOT_MISSING", "Бота нет.", {
      details: { bitrixError: "BOT_OWNERSHIP_ERROR" }, isExpectedRefusal: true,
    }));
    await expect(foreign.registration.disconnect(FAMILY)).resolves.toMatchObject({ botLeft: { code: "AGENT_BITRIX24_BOT_STATE_UNKNOWN" } });

    const gone = setup();
    await accept(gone.registration);
    gone.client.unregisterBot.mockRejectedValueOnce(new AppError("AGENT_BITRIX24_BOT_MISSING", "Бота нет.", {
      details: { bitrixError: "BOT_NOT_FOUND" }, isExpectedRefusal: true,
    }));
    await expect(gone.registration.disconnect(FAMILY)).resolves.toMatchObject({ botLeft: null });
    expect(gone.client.unregisterBot).toHaveBeenCalledWith(WEBHOOK, { id: 456, token: expect.stringMatching(/^[0-9a-f]{40}$/u) });

    await expect(gone.registration.disconnect(FAMILY)).resolves.toBeNull();
  });

  it("does not claim the bot is gone when its registration was never confirmed", async () => {
    const { client, registration, row } = setup();
    client.scopes.mockRejectedValueOnce(bitrixError("AGENT_BITRIX24_PORTAL_UNAVAILABLE"));
    await accept(registration);

    await expect(registration.disconnect(FAMILY)).resolves.toMatchObject({ botLeft: { code: "AGENT_BITRIX24_BOT_STATE_UNKNOWN" } });
    expect(client.unregisterBot).not.toHaveBeenCalled();
    expect(row()).toBeNull();
  });
});
