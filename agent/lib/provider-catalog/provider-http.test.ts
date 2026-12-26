/**
 * Provider request boundary tests.
 *
 * Constructs covered:
 * - One deadline over headers and body that holds even when fetch ignores cancellation.
 * - A named reason for every way a request can fail, with the provider's words kept for the log.
 * - `failureReasonFromResponse`: statuses, envelopes, and refusals hidden in a 200 answer.
 */
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../app-error.js";
import { createFetch, jsonResponse, REQUEST_TIMEOUT_MS } from "./provider-catalog-test-helpers.js";
import type { ProviderCatalogFetch } from "./provider-catalog-types.js";
import { failureReasonFromResponse, providerFailure, type FailureSource } from "./provider-failure.js";
import { requestProviderJson } from "./provider-http.js";

function request(fetch: ProviderCatalogFetch, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
  return requestProviderJson({ apiKey: "secret", fetch, source: "deepseek", timeoutMs, url: "https://provider.test/" });
}

describe("requestProviderJson", () => {
  it("returns the decoded body", async () => {
    await expect(request(createFetch(jsonResponse({ data: [1] })))).resolves.toEqual({ data: [1] });
  });

  it.each<[string, ProviderCatalogFetch]>([
    ["never answers", () => new Promise<Response>(() => undefined)],
    ["stalls in the middle of the body", async () => new Response(new ReadableStream<Uint8Array>({ start: () => undefined }))],
  ])("gives up at the deadline when the provider %s", async (_case, answer) => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(answer);
      const outcome = request(fetch).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);

      expect(await outcome).toMatchObject({ code: "AGENT_PROVIDER_TIMEOUT" });
      expect((fetch.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the real cause of a broken connection", async () => {
    const cause = new TypeError("fetch failed", { cause: Object.assign(new Error("dns"), { code: "ENOTFOUND" }) });

    await expect(request(vi.fn().mockRejectedValue(cause))).rejects.toMatchObject({
      cause,
      code: "AGENT_PROVIDER_NETWORK_FAILED",
    });
  });

  it("names a refusal and keeps the provider's words for the log", async () => {
    const response = jsonResponse({ error: { message: "Authentication Fails", type: "authentication_error" } }, 401);

    const error = await request(createFetch(response)).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({
      code: "AGENT_PROVIDER_KEY_REJECTED",
      details: { providerText: "Authentication Fails", statusCode: 401 },
    });
    expect((error as AppError).message).not.toContain("Authentication Fails");
  });

  it("tells a page of a proxy from a list", async () => {
    await expect(request(createFetch(new Response("<html>Sign in</html>")))).rejects.toMatchObject({
      code: "AGENT_PROVIDER_ANSWER_UNREADABLE",
    });
  });

  it.each([0, -1, 30_001, 1.5])("refuses an unsafe deadline %s", async (timeoutMs) => {
    await expect(request(createFetch(jsonResponse({})), timeoutMs)).rejects.toMatchObject({
      code: "AGENT_PROVIDER_TIMEOUT_INVALID",
    });
  });
});

describe("failureReasonFromResponse", () => {
  it.each<[FailureSource, number, unknown, string]>([
    ["openrouter", 401, { error: { code: 401, message: "User not found." } }, "key-rejected"],
    ["deepseek", 402, { error: { message: "Insufficient Balance" } }, "no-money"],
    ["opencode-go", 403, { error: { message: "OpenCode Go subscription required.", type: "EntitlementError" } }, "access-denied"],
    ["openrouter", 404, { error: { code: 404, message: "No endpoints found" } }, "model-not-found"],
    ["openrouter", 400, { error: { message: "bad request" } }, "request-rejected"],
    ["neuraldeep", 429, { error: { code: "429", message: "Лимит" } }, "busy"],
    ["groq", 498, "", "busy"],
    ["minimax", 529, {}, "unavailable"],
    ["neuraldeep", 504, { detail: "timeout" }, "unavailable"],
    ["openrouter", 200, { error: { code: 402, message: "More credits" } }, "no-money"],
    ["openrouter", 200, { unexpected: true }, "answer-unreadable"],
    ["minimax", 400, { error: { message: "insufficient balance (1008)", type: "invalid" } }, "no-money"],
    ["minimax", 500, { error: { message: "plan does not support model (2061)" } }, "access-denied"],
    ["deepseek", 500, { error: { message: "limit (1008)" } }, "unavailable"],
  ])("%s %i %j means %s", (source, status, body, reason) => {
    expect(failureReasonFromResponse(source, status, JSON.stringify(body)).reason).toBe(reason);
  });
});

describe("providerFailure", () => {
  it("shows the provider's words only in Russian and without terminal commands", () => {
    const russian = providerFailure("busy", "neuraldeep", { providerText: "Недельный лимит\u001b[2J исчерпан" });
    const english = providerFailure("busy", "groq", { providerText: "Rate limit reached" });

    expect(russian.message).toContain("Недельный лимит");
    expect(russian.message).not.toContain("\u001b");
    expect(english.message).not.toContain("Rate limit");
  });
});
