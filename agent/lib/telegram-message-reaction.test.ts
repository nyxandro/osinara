/**
 * Telegram reaction delivery tests.
 *
 * Constructs covered:
 * - `setTelegramMessageReaction`: exact current-message Bot API request, bounded in time.
 * - A broken connection, a server error and a short rate limit are repeated: setting the same reaction
 *   again changes nothing. A refusal is final.
 * - A reaction that could not be set never fails the turn: it is logged and reported to the caller.
 */
import type { TelegramHandle } from "../runtime/telegram/channel-types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sleep = vi.hoisted(() => vi.fn(async (_milliseconds: number) => undefined));
vi.mock("node:timers/promises", () => ({ setTimeout: sleep }));

import { setTelegramMessageReaction } from "./telegram-message-reaction.js";

const APPLIED = { body: { ok: true, result: true }, ok: true, status: 200 };

function handle(...answers: unknown[]) {
  const request = vi.fn();
  for (const answer of answers) {
    if (answer instanceof Error) request.mockRejectedValueOnce(answer);
    else request.mockResolvedValueOnce(answer);
  }
  return { request, telegram: { chatId: "-100123", request } as unknown as TelegramHandle };
}

const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });

describe("setTelegramMessageReaction", () => {
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    sleep.mockClear();
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function set(telegram: TelegramHandle, messageId = "42", emoji = "👌") {
    return await setTelegramMessageReaction(telegram, messageId, emoji);
  }

  it("sets one small reaction on the verified current message, within a deadline", async () => {
    const target = handle(APPLIED);

    await expect(set(target.telegram)).resolves.toBe("applied");
    expect(target.request).toHaveBeenCalledExactlyOnceWith("setMessageReaction", {
      chat_id: "-100123",
      is_big: false,
      message_id: 42,
      reaction: [{ emoji: "👌", type: "emoji" }],
    }, { signal: expect.any(AbortSignal) });
  });

  it("rejects an invalid inbound message id before calling Telegram", async () => {
    const target = handle(APPLIED);

    await expect(set(target.telegram, "message-42")).rejects.toThrowError(/AGENT_TELEGRAM_REACTION_TARGET_INVALID/u);
    expect(target.request).not.toHaveBeenCalled();
  });

  it("keeps a provider-declined reaction silent and does not repeat it", async () => {
    const target = handle({ body: { description: "reaction not allowed", ok: false }, ok: false, status: 400 });

    await expect(set(target.telegram)).resolves.toBe("unavailable");
    expect(target.request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the connection broke", reset()],
    ["Telegram did not answer in time", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
    ["Telegram had a server error", { body: { description: "Bad Gateway", ok: false }, ok: false, status: 502 }],
    ["Telegram asked to wait a little", { body: { ok: false, parameters: { retry_after: 2 } }, ok: false, status: 429 }],
  ])("sets the reaction on the next attempt when %s", async (_case, first) => {
    const target = handle(first, APPLIED);

    await expect(set(target.telegram)).resolves.toBe("applied");
    expect(target.request).toHaveBeenCalledTimes(2);
    expect(logged).not.toHaveBeenCalled();
  });

  it("gives up after three attempts without failing the turn, and logs why once", async () => {
    // 23.12.2026: one reset connection failed the turn and posted a failure notice in an open group.
    const target = handle(reset(), reset(), reset(), APPLIED);

    await expect(set(target.telegram)).resolves.toBe("failed");
    expect(target.request).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1_000], [3_000]]);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(logged.mock.calls[0]![0]))).toMatchObject({
      attempts: 3, causeCode: "ECONNRESET", code: "AGENT_TELEGRAM_REACTION_DELIVERY_FAILED",
    });
  });

  it.each([
    ["a long rate limit", { body: { ok: false, parameters: { retry_after: 60 } }, ok: false, status: 429 }],
    ["a malformed acknowledgement", { body: { ok: true, result: false }, ok: true, status: 200 }],
    ["an empty acknowledgement", { body: null, ok: true, status: 200 }],
  ])("reports %s at once, without waiting or failing the turn", async (_case, answer) => {
    const target = handle(answer, APPLIED);

    await expect(set(target.telegram)).resolves.toBe("failed");
    expect(target.request).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("does not hide a fault of the code behind a network failure", async () => {
    const fault = new TypeError("Cannot read properties of undefined (reading 'chat_id')");

    await expect(set(handle(fault).telegram)).rejects.toBe(fault);
  });
});
