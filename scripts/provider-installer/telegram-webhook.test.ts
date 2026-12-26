/**
 * Telegram webhook registration tests.
 *
 * Constructs covered:
 * - `configureTelegramWebhook`: registers and verifies one exact HTTPS target, with our certificate
 *   uploaded as a file for a bare IP; refusals are explained, Telegram's words stay in the cause.
 * - `readTelegramWebhook`, `deleteTelegramWebhook`.
 */
import { describe, expect, it, vi } from "vitest";

import { TEST_CERTIFICATE } from "./address/certificate.test-support.js";
import {
  configureTelegramWebhook,
  deleteTelegramWebhook,
  readTelegramWebhook,
  type ConfigureTelegramWebhookOptions,
} from "./telegram-webhook.js";

const TOKEN = "123456:Abc_def-123";
const URL_BY_NAME = "https://bot.example.com/v1/telegram";

interface Call {
  readonly body: unknown;
  readonly method: string;
}

/** Answers `setWebhook` and `getWebhookInfo` like Telegram and records what was sent. */
function telegram(input: { info?: Record<string, unknown>; refusal?: { description: string; status: number } } = {}) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").at(-1)!;
    calls.push({ body: init?.body, method });
    if (method !== "getWebhookInfo" && input.refusal !== undefined) {
      const { description, status } = input.refusal;
      return Response.json({ description, error_code: status, ok: false }, { status });
    }
    return Response.json({
      ok: true,
      result: method === "getWebhookInfo"
        ? { has_custom_certificate: false, pending_update_count: 0, url: URL_BY_NAME, ...input.info }
        : true,
    });
  });
  return { calls, fetch };
}

function configure(fetch: typeof globalThis.fetch, overrides: Partial<ConfigureTelegramWebhookOptions> = {}): Promise<void> {
  return configureTelegramWebhook({
    fetch,
    hostname: "bot.example.com",
    secretToken: "webhook_secret-123",
    timeoutMs: 30_000,
    token: TOKEN,
    ...overrides,
  });
}

describe("configureTelegramWebhook", () => {
  it("sets and verifies the exact Osinara webhook without dropping queued updates", async () => {
    const { calls, fetch } = telegram();
    await expect(configure(fetch)).resolves.toBeUndefined();
    expect(calls.map(({ method }) => method)).toEqual(["setWebhook", "getWebhookInfo"]);
    expect(JSON.parse(String(calls[0]?.body))).toEqual({
      allowed_updates: ["message", "callback_query", "my_chat_member"],
      secret_token: "webhook_secret-123",
      url: URL_BY_NAME,
    });
  });

  it("uploads our own certificate as a file for a bare IP address", async () => {
    const url = "https://8.8.4.4/v1/telegram";
    const { calls, fetch } = telegram({ info: { has_custom_certificate: true, url } });
    await configure(fetch, { certificatePem: TEST_CERTIFICATE, hostname: "8.8.4.4" });

    const form = calls[0]?.body as FormData;
    expect(form.get("url")).toBe(url);
    expect(form.get("secret_token")).toBe("webhook_secret-123");
    expect(JSON.parse(String(form.get("allowed_updates")))).toEqual(["message", "callback_query", "my_chat_member"]);
    const file = form.get("certificate");
    expect(file).toBeInstanceOf(File);
    await expect((file as File).text()).resolves.toBe(TEST_CERTIFICATE);
  });

  it.each([
    ["an IP without a certificate", { hostname: "8.8.4.4" }],
    ["a name with one", { certificatePem: TEST_CERTIFICATE }],
    ["a private key instead of a certificate", { certificatePem: "-----BEGIN PRIVATE KEY-----", hostname: "8.8.4.4" }],
  ])("sends nothing for %s", async (_case, overrides) => {
    const { calls, fetch } = telegram();
    await expect(configure(fetch, overrides)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_TELEGRAM_WEBHOOK_INPUT_INVALID",
    });
    expect(calls).toEqual([]);
  });

  it.each([
    ["the address was not kept", { url: "" }],
    ["the certificate is not the one that was sent", { has_custom_certificate: true }],
  ])("fails when %s", async (_case, info) => {
    await expect(configure(telegram({ info }).fetch)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_TELEGRAM_WEBHOOK_VERIFY_FAILED",
    });
  });

  it.each([
    [401, "Unauthorized", "OSINARA_INSTALL_TELEGRAM_TOKEN_REJECTED"],
    [429, "Too Many Requests: retry after 3", "OSINARA_INSTALL_TELEGRAM_WEBHOOK_SET_FAILED"],
    [400, "Bad Request: bad webhook: Failed to resolve host: Name or service not known", "OSINARA_INSTALL_TELEGRAM_WEBHOOK_SET_FAILED"],
    [400, "Bad Request: bad webhook: IP address 10.0.0.1 is reserved", "OSINARA_INSTALL_TELEGRAM_WEBHOOK_SET_FAILED"],
    [400, "Bad Request: something new", "OSINARA_INSTALL_TELEGRAM_WEBHOOK_SET_FAILED"],
  ])("explains the refusal %i %s and keeps it in the cause", async (status, description, code) => {
    await expect(configure(telegram({ refusal: { description, status } }).fetch)).rejects.toMatchObject({
      cause: { message: expect.stringMatching(new RegExp(`${status}.*${description.slice(0, 20)}`, "u")) },
      code,
      hint: expect.stringMatching(/[а-я]/u),
    });
  });

  it("does not expose the token when the connection fails", async () => {
    await expect(configure(vi.fn().mockRejectedValue(new Error("network")))).rejects.toMatchObject({
      code: "OSINARA_INSTALL_TELEGRAM_REQUEST_FAILED",
      message: expect.not.stringContaining(TOKEN),
    });
  });
});

describe("readTelegramWebhook", () => {
  it("returns the address and the last delivery error with its time", async () => {
    const { fetch } = telegram({
      info: { last_error_date: 1_798_139_000, last_error_message: "Connection timed out", pending_update_count: 2 },
    });
    await expect(readTelegramWebhook(TOKEN, { fetch, timeoutMs: 1_000 })).resolves.toEqual({
      hasCustomCertificate: false,
      lastErrorAt: new Date(1_798_139_000_000),
      lastErrorMessage: "Connection timed out",
      pendingUpdateCount: 2,
      url: URL_BY_NAME,
    });
    await expect(readTelegramWebhook(TOKEN, { fetch: telegram({ info: { url: "" } }).fetch, timeoutMs: 1_000 }))
      .resolves.toMatchObject({ lastErrorAt: null, lastErrorMessage: null, url: "" });
  });

  it("does not make up a state from an answer it cannot read", async () => {
    const { fetch } = telegram({ info: { url: 5 } });
    await expect(readTelegramWebhook(TOKEN, { fetch, timeoutMs: 1_000 }))
      .rejects.toMatchObject({ code: "OSINARA_INSTALL_TELEGRAM_WEBHOOK_STATE_INVALID" });
  });
});

describe("deleteTelegramWebhook", () => {
  it("keeps the messages that are waiting", async () => {
    const { calls, fetch } = telegram();
    await deleteTelegramWebhook(TOKEN, { fetch, timeoutMs: 1_000 });
    expect(calls).toEqual([{ body: "{}", method: "deleteWebhook" }]);
  });
});
