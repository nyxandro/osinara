/**
 * Telegram calls that change a message the bot sent.
 *
 * Constructs covered:
 * - An ordinary and a rich text go out with the method and the fields Telegram asks for.
 * - "Not modified" and "already deleted" are what was asked for; other refusals keep their reason.
 * - A lost connection, a rate limit or a server error leaves the outcome unknown.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { ownMessageTelegram } from "./own-message-telegram.js";

function telegram(...responses: Array<Response | Error>) {
  const fetchImplementation = vi.fn(async (_url: string, _init: RequestInit) => {
    const response = responses.shift()!;
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal("fetch", fetchImplementation);
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "123456:test-token");
  return fetchImplementation;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status });
const refused = (description: string) => json({ description, ok: false }, 400);
const plain = { chatId: "101", chunk: { format: "plain" as const, media: [], text: "Новый текст" }, messageId: "50" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ownMessageTelegram.edit", () => {
  it("edits an ordinary message as text and a formatted one as a rich message", async () => {
    const calls = telegram(json({ ok: true, result: { message_id: 50 } }), json({ ok: true, result: { message_id: 50 } }));

    await ownMessageTelegram.edit(plain);
    await ownMessageTelegram.edit({ ...plain, chunk: { format: "rich", media: [], text: "**Новый**" } });

    expect(calls.mock.calls[0]![0]).toMatch(/\/editMessageText$/u);
    expect(calls.mock.calls.map((call) => JSON.parse(String(call[1].body)))).toEqual([
      { chat_id: "101", message_id: 50, text: "Новый текст" },
      { chat_id: "101", message_id: 50, rich_message: { markdown: "**Новый**" } },
    ]);
  });

  it("takes an unchanged message for a done edit", async () => {
    telegram(refused("Bad Request: message is not modified"));
    await expect(ownMessageTelegram.edit(plain)).resolves.toEqual({ media: [] });

    // With files the answer names none of them, so what is known about them stays.
    telegram(refused("Bad Request: message is not modified"));
    const media = [{ bytes: Buffer.from("x"), fileName: "a.png", id: "f1", kind: "photo" as const, mediaType: "image/png" }];
    await expect(ownMessageTelegram.edit({ ...plain, chunk: { format: "rich", media: media as never, text: "![](tg://photo?id=f1)" } })).resolves.toEqual({ media: null });
  });

  it.each([
    ["Bad Request: message to edit not found", "AGENT_OWN_MESSAGE_GONE"],
    ["Bad Request: there is no text in the message to edit", "AGENT_OWN_MESSAGE_NOT_TEXT"],
    ["Bad Request: message can't be edited", "AGENT_OWN_MESSAGE_NOT_TEXT"],
    ["Bad Request: can't parse entities", "AGENT_OWN_MESSAGE_REFUSED"],
  ])("tells «%s» apart", async (description, code) => {
    telegram(refused(description));
    await expect(ownMessageTelegram.edit(plain)).rejects.toMatchObject({ code });
  });

  it.each([["a lost connection", new Error("socket")], ["a server error", json({ ok: false }, 502)], ["a rate limit", json({ ok: false }, 429)]])(
    "does not know the outcome after %s",
    async (_name, response) => {
      telegram(response);
      await expect(ownMessageTelegram.edit(plain)).rejects.toMatchObject({ code: "AGENT_OWN_MESSAGE_UNCONFIRMED" });
    },
  );
});

describe("ownMessageTelegram.delete", () => {
  it("deletes each part, one that is already gone included", async () => {
    const calls = telegram(json({ ok: true, result: true }), refused("Bad Request: message to delete not found"));

    expect(await ownMessageTelegram.delete({ chatId: "-1001", messageIds: ["8430", "8431"] })).toEqual({ removed: 1 });

    expect(calls.mock.calls.map((call) => JSON.parse(String(call[1].body)))).toEqual([
      { chat_id: "-1001", message_id: 8430 }, { chat_id: "-1001", message_id: 8431 },
    ]);
  });

  it("says when the message is too old", async () => {
    telegram(refused("Bad Request: message can't be deleted"));
    await expect(ownMessageTelegram.delete({ chatId: "-1001", messageIds: ["8430"] })).rejects.toMatchObject({ code: "AGENT_OWN_MESSAGE_TOO_OLD" });
  });
});
