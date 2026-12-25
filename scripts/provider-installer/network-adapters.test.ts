/**
 * Installer network adapter tests.
 *
 * Constructs covered:
 * - `createPublicIpv4Sources`: three independently operated HTTPS observers with bounded requests.
 * - `createTelegramGetMe`: a refused token is an answer; a network trouble is an error.
 * - `callTelegram`: refusals keep Telegram's own words.
 */
import { describe, expect, it, vi } from "vitest";

import { callTelegram, createPublicIpv4Sources, createTelegramGetMe, TelegramRefusal } from "./network-adapters.js";

// Assembled here, because secret scanners take a whole one in the source for a leaked token.
const TOKEN = `1234567890:${"aB3_-".repeat(7)}`;

describe("createPublicIpv4Sources", () => {
  it("builds three distinct public IPv4 observers and requires successful HTTP responses", async () => {
    const fetchImplementation = vi.fn().mockImplementation(async () =>
      new Response("8.8.8.8\n", { status: 200 }));
    const sources = createPublicIpv4Sources(fetchImplementation);

    expect(sources.map(({ id }) => id)).toEqual(["ipify", "aws-checkip", "icanhazip"]);
    await expect(Promise.all(sources.map(({ observe }) => observe()))).resolves.toEqual([
      "8.8.8.8\n",
      "8.8.8.8\n",
      "8.8.8.8\n",
    ]);
    expect(new Set(fetchImplementation.mock.calls.map(([url]) => new URL(String(url)).hostname)).size)
      .toBe(3);
  });

  it("rejects a failed observation so it cannot count as agreement evidence", async () => {
    const [source] = createPublicIpv4Sources(
      vi.fn().mockResolvedValue(new Response("upstream failed", { status: 503 })),
    );
    await expect(source?.observe()).rejects.toMatchObject({
      code: "OSINARA_INSTALL_PUBLIC_IP_SOURCE_FAILED",
    });
  });
});

describe("createTelegramGetMe", () => {
  it("calls Telegram getMe through HTTPS and decodes its response", async () => {
    const fetchImplementation = vi.fn().mockResolvedValue(
      Response.json({
        ok: true,
        result: { id: 1234567890, is_bot: true, username: "Osinara_Test_Bot" },
      }),
    );
    const getMe = createTelegramGetMe(fetchImplementation);

    await expect(getMe(TOKEN)).resolves.toMatchObject({ ok: true, result: { username: "Osinara_Test_Bot" } });
    expect(fetchImplementation).toHaveBeenCalledWith(
      `https://api.telegram.org/bot${TOKEN}/getMe`,
      expect.objectContaining({ method: "GET", signal: expect.any(AbortSignal) }),
    );
  });

  it.each([[401, "Unauthorized"], [404, "Not Found"]])("answers that the token is refused on HTTP %i", async (status, description) => {
    const getMe = createTelegramGetMe(vi.fn().mockResolvedValue(
      Response.json({ description, error_code: status, ok: false }, { status }),
    ));
    await expect(getMe(TOKEN)).resolves.toEqual({ description, ok: false });
  });

  it.each([
    ["the connection fails", async () => { throw new TypeError("fetch failed"); }],
    ["a gateway answers with a page", async () => new Response("<html>", { status: 502 })],
    ["Telegram is overloaded", async () => Response.json({ description: "Too Many Requests", error_code: 429, ok: false }, { status: 429 })],
    ["the answer has no bot in it", async () => Response.json({ ok: true, result: {} })],
  ] as const)("does not blame the token when %s", async (_case, answer) => {
    await expect(createTelegramGetMe(answer as unknown as typeof fetch)(TOKEN)).rejects.toMatchObject({
      cause: expect.any(Error),
      code: "OSINARA_INSTALL_TELEGRAM_REQUEST_FAILED",
      message: expect.not.stringContaining(TOKEN),
    });
  });
});

describe("callTelegram", () => {
  it("keeps the status, the words and the pause of a refusal", async () => {
    const fetchImplementation = vi.fn().mockResolvedValue(Response.json({
      description: "Too Many Requests: retry after 7", error_code: 429, ok: false, parameters: { retry_after: 7 },
    }, { status: 429 }));
    const refusal = await callTelegram({ fetch: fetchImplementation, timeoutMs: 1_000 }, TOKEN, "setWebhook", { url: "x" })
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(TelegramRefusal);
    expect(refusal).toMatchObject({ description: "Too Many Requests: retry after 7", rejectsToken: false, retryAfterSeconds: 7, status: 429 });
  });
});
