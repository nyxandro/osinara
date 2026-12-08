/**
 * Bitrix24 REST client tests over a fake `fetch`.
 *
 * Constructs covered:
 * - The webhook address is built per call; bot methods carry `botId` and `botToken` in the body.
 * - At most 2 calls a second per portal, shared by every caller; another portal does not wait.
 * - Bitrix's errors become the connector's codes, with no automatic repeat.
 * - A write that may have happened is "outcome unknown"; a read that failed is "portal unavailable".
 * - Neither the webhook token, nor the bot token, nor a one-time download address reaches a log or an error.
 *
 * What a fake cannot catch — the real shape of Bitrix's answers — is step 0 and the live check.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBitrix24Client, type Bitrix24Bot, type Bitrix24Webhook } from "./bitrix24-client.js";

const WEBHOOK: Bitrix24Webhook = { host: "example.bitrix24.ru", token: "webhooksecret0123", userId: 1 };
const BOT: Bitrix24Bot = { id: 456, token: "botsecret0123456789" };
const CHAT = { dialogId: "chat12", title: "Проект" };
const DOWNLOAD_URL = "https://example.bitrix24.ru/disk/one-time/downloadsecret999/";

type FakeFetch = ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status });
}

function client(fetch: FakeFetch) {
  return createBitrix24Client({
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => Date.now(),
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  });
}

function body(fetch: FakeFetch, call = 0): Record<string, unknown> {
  return JSON.parse(String(fetch.mock.calls[call]![1]!.body)) as Record<string, unknown>;
}

const logged: string[] = [];

beforeEach(() => {
  logged.length = 0;
  for (const level of ["error", "warn", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("bitrix24 client", () => {
  it("sends a bot's message to the webhook address with the bot's id and token in the body", async () => {
    const fetch: FakeFetch = vi.fn(async () => json({ result: { id: 9001 } }));

    await expect(client(fetch).sendMessage(WEBHOOK, BOT, { chat: CHAT, replyId: 7, text: "Привет" }))
      .resolves.toEqual({ messageId: 9001 });

    expect(fetch.mock.calls[0]![0]).toBe("https://example.bitrix24.ru/rest/1/webhooksecret0123/imbot.v2.Chat.Message.send");
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "POST" });
    expect(body(fetch)).toEqual({
      botId: 456,
      botToken: "botsecret0123456789",
      dialogId: "chat12",
      fields: { message: "Привет", replyId: 7 },
    });
  });

  it("registers a supervisor bot that fetches its events, with its token inside the fields", async () => {
    const fetch: FakeFetch = vi.fn(async () => json({ result: { bot: { id: 456 }, users: [] } }));

    await expect(client(fetch).registerBot(WEBHOOK, { code: "osinara", name: "Осинара", token: BOT.token, type: "supervisor" }))
      .resolves.toEqual({ botId: 456 });
    expect(body(fetch)).toEqual({
      fields: {
        botToken: BOT.token,
        code: "osinara",
        eventMode: "fetch",
        properties: { name: "Осинара" },
        type: "supervisor",
      },
    });
  });

  it("reads the webhook's own rights and the bot's events", async () => {
    const fetch: FakeFetch = vi.fn(async (url: string) => url.endsWith("/scope")
      ? json({ result: ["imbot"] })
      : json({ result: { events: [{ data: {}, eventId: 3, type: "ONIMBOTV2JOINCHAT" }], hasMore: false, nextOffset: 4 } }));
    const bitrix = client(fetch);

    await expect(bitrix.scopes(WEBHOOK)).resolves.toEqual(["imbot"]);
    await expect(bitrix.events(WEBHOOK, BOT, { limit: 100, offset: 3 })).resolves.toEqual({
      events: [{ data: {}, eventId: 3, type: "ONIMBOTV2JOINCHAT" }], hasMore: false, nextOffset: 4,
    });
    expect(body(fetch, 1)).toEqual({ botId: 456, botToken: BOT.token, limit: 100, offset: 3 });
  });

  it("starts at most 2 calls a second on one portal, whoever makes them; another portal does not wait", async () => {
    vi.useFakeTimers({ now: 0 });
    const started: Array<[string, number]> = [];
    const fetch: FakeFetch = vi.fn(async (url: string) => {
      started.push([new URL(url).host, Date.now()]);
      return json({ result: url.endsWith("/scope") ? ["imbot"] : { id: 1 } });
    });
    const bitrix = client(fetch);

    const calls = Promise.all([
      bitrix.scopes(WEBHOOK),
      bitrix.sendMessage(WEBHOOK, BOT, { chat: CHAT, text: "a" }),
      bitrix.scopes(WEBHOOK),
      bitrix.scopes({ ...WEBHOOK, host: "other.bitrix24.ru" }),
    ]);
    await vi.advanceTimersByTimeAsync(2_000);
    await calls;

    const startsOn = (host: string) => started.filter(([started]) => started === host).map(([, at]) => at);
    expect(startsOn("example.bitrix24.ru")).toEqual([0, 500, 1_000]);
    expect(startsOn("other.bitrix24.ru")).toEqual([0]);
  });

  it.each([
    ["a burst over the rate", 503, "QUERY_LIMIT_EXCEEDED", "Too many requests"],
    ["a method blocked for its time", 429, "OPERATION_TIME_LIMIT", "Method is blocked due to operation time limit"],
  ])("answers %s with RATE_LIMITED and does not repeat the call", async (_case, status, error, description) => {
    const fetch: FakeFetch = vi.fn(async () => json({ error, error_description: description }, status));

    await expect(client(fetch).sendMessage(WEBHOOK, BOT, { chat: CHAT, text: "a" }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_RATE_LIMITED" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("tells a bot outside the chat from a portal closed to applications", async () => {
    const outside: FakeFetch = vi.fn(async () => json({ error: "ACCESS_DENIED", error_description: "Access denied" }, 403));
    const closed: FakeFetch = vi.fn(async () => json({
      error: "ACCESS_DENIED", error_description: "REST is available only by subscription",
    }, 401));

    const notIn = await client(outside).sendMessage(WEBHOOK, BOT, { chat: CHAT, text: "a" }).catch((error: unknown) => error);
    expect(notIn).toMatchObject({ code: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });
    expect((notIn as Error).message).toContain("«Проект»");
    await expect(client(closed).sendMessage(WEBHOOK, BOT, { chat: CHAT, text: "a" }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_REST_UNAVAILABLE" });
  });

  it("names a full Drive, a refused webhook and a removed bot", async () => {
    const full: FakeFetch = vi.fn(async () => json({ error: "STORAGE_QUOTA_EXCEEDED", error_description: "Not enough space on the Drive" }, 400));
    await expect(client(full).uploadFile(WEBHOOK, BOT, { chat: CHAT, content: Buffer.from("zip"), name: "a.zip" }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_STORAGE_FULL" });

    for (const error of ["INVALID_CREDENTIALS", "NO_AUTH_FOUND", "insufficient_scope"]) {
      const refused: FakeFetch = vi.fn(async () => json({ error, error_description: "refused" }, 401));
      await expect(client(refused).scopes(WEBHOOK)).rejects.toMatchObject({ code: "AGENT_BITRIX24_WEBHOOK_INVALID" });
    }
    const removed: FakeFetch = vi.fn(async () => json({ error: "BOT_NOT_FOUND", error_description: "Bot not found" }, 400));
    await expect(client(removed).events(WEBHOOK, BOT, { limit: 100, offset: 0 }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_BOT_MISSING" });
  });

  it("keeps Bitrix's own code for the caller when it has no meaning of its own here", async () => {
    const fetch: FakeFetch = vi.fn(async () => json({ error: "MESSAGE_ACCESS_DENIED", error_description: "hidden" }, 403));

    await expect(client(fetch).messageContext(WEBHOOK, BOT, { chat: CHAT, messageId: 5, range: 50 }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_CALL_FAILED", details: { bitrixError: "MESSAGE_ACCESS_DENIED" } });
  });

  it("calls a write that timed out or failed on the server unknown, and such a read unavailable", async () => {
    const timedOut: FakeFetch = vi.fn(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const failed: FakeFetch = vi.fn(async () => json({ error: "INTERNAL_SERVER_ERROR", error_description: "Internal server error" }, 500));
    const broken: FakeFetch = vi.fn(async () => new Response("<html>bad gateway</html>", { status: 502 }));

    for (const fetch of [timedOut, failed, broken]) {
      const write = await client(fetch).sendMessage(WEBHOOK, BOT, { chat: CHAT, text: "a" }).catch((error: unknown) => error);
      expect(write).toMatchObject({ code: "AGENT_BITRIX24_OUTCOME_UNKNOWN" });
      expect((write as Error).message).toContain("«Проект»");
      await expect(client(fetch).messageContext(WEBHOOK, BOT, { chat: CHAT, messageId: 5, range: 10 }))
        .rejects.toMatchObject({ code: "AGENT_BITRIX24_PORTAL_UNAVAILABLE" });
    }
  });

  it("treats a sent message without its number as possibly sent", async () => {
    const fetch: FakeFetch = vi.fn(async () => json({ result: { unexpected: true } }));
    await expect(client(fetch).sendMessage(WEBHOOK, BOT, { chat: CHAT, text: "a" }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_OUTCOME_UNKNOWN" });
  });

  it("keeps the webhook token, the bot token and a download address out of logs and errors", async () => {
    // A transport error may echo whatever the request carried: its address and its body.
    const dropped: FakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
      throw new TypeError("fetch failed", { cause: new Error(`connect ECONNRESET ${url} body ${String(init?.body)}`) });
    });
    const download: FakeFetch = vi.fn(async (url: string) => url === DOWNLOAD_URL
      ? (() => {
          throw new TypeError("fetch failed", { cause: new Error(`socket hang up ${DOWNLOAD_URL}`) });
        })()
      : json({ result: { downloadUrl: DOWNLOAD_URL } }));

    const failures = [
      await client(dropped).sendMessage(WEBHOOK, BOT, { chat: CHAT, text: "a" }).catch((error: unknown) => error),
      await client(dropped).scopes(WEBHOOK).catch((error: unknown) => error),
      await client(download).downloadFile(WEBHOOK, BOT, { fileId: 77, maxBytes: 1_000 }).catch((error: unknown) => error),
    ];

    const chain = (error: unknown): string => {
      const parts: string[] = [];
      for (let current = error; current instanceof Error; current = current.cause) parts.push(current.name, current.message, String(current.stack));
      return parts.join("\n");
    };
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(Error);
      for (const secret of [WEBHOOK.token, BOT.token, "downloadsecret999"]) {
        expect(chain(failure)).not.toContain(secret);
        expect(JSON.stringify((failure as { details?: unknown }).details ?? {})).not.toContain(secret);
      }
    }
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of [WEBHOOK.token, BOT.token, "downloadsecret999"]) expect(logged.join("\n")).not.toContain(secret);
  });

  it("downloads a file through its one-time address and refuses one over the limit", async () => {
    const fetch: FakeFetch = vi.fn(async (url: string) => url === DOWNLOAD_URL
      ? new Response(Buffer.from("0123456789"))
      : json({ result: { downloadUrl: DOWNLOAD_URL } }));

    await expect(client(fetch).downloadFile(WEBHOOK, BOT, { fileId: 77, maxBytes: 10 }))
      .resolves.toEqual(Buffer.from("0123456789"));
    expect(body(fetch)).toEqual({ botId: 456, botToken: BOT.token, fileId: 77 });
    await expect(client(fetch).downloadFile(WEBHOOK, BOT, { fileId: 77, maxBytes: 9 }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_FILE_TOO_LARGE" });
  });

  it("does not follow a download address outside the portal", async () => {
    for (const downloadUrl of ["https://elsewhere.example/file", "http://example.bitrix24.ru/rest/download.json?token=x"]) {
      const fetch: FakeFetch = vi.fn(async () => json({ result: { downloadUrl } }));
      await expect(client(fetch).downloadFile(WEBHOOK, BOT, { fileId: 77, maxBytes: 10 }))
        .rejects.toMatchObject({ code: "AGENT_BITRIX24_RESPONSE_INVALID" });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
});
