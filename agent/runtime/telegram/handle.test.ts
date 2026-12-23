/**
 * The Telegram handle of a conversation.
 *
 * Constructs covered:
 * - A raw request carries the caller's deadline to the network, and a call without one sets none.
 */
import { describe, expect, it, vi } from "vitest";

import { buildTelegramHandle } from "./handle.js";
import { telegramInitialState } from "./telegram-session.js";

function handle() {
  const send = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ ok: true, result: true }));
  const state = { ...telegramInitialState("osinara_bot"), chatId: "-1009" };
  return { send, telegram: buildTelegramHandle({ state, transport: { api: { fetch: send as never }, credentials: { botToken: "t" } } }) };
}

describe("raw Telegram request", () => {
  it("ends with the caller's signal", async () => {
    const { send, telegram } = handle();
    const signal = AbortSignal.timeout(5_000);

    await telegram.request("setMessageReaction", { chat_id: "-1009" }, { signal });

    expect(send.mock.calls[0]![1]).toMatchObject({ body: JSON.stringify({ chat_id: "-1009" }), method: "POST", signal });
  });

  it("sets no deadline of its own", async () => {
    const { send, telegram } = handle();
    await telegram.request("getChat", { chat_id: "-1009" });
    expect(send.mock.calls[0]![1]).not.toHaveProperty("signal");
  });
});
