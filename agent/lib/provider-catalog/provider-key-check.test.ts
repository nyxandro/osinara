/**
 * Provider key check tests.
 *
 * Constructs covered:
 * - The free address each provider is asked at, OpenRouter's model list not among them.
 * - Standings that become warnings: no money, never paid, a used up limit.
 * - An unknown answer shape still proves the key.
 */
import { describe, expect, it } from "vitest";

import { createRoutedFetch, jsonResponse, REQUEST_TIMEOUT_MS } from "./provider-catalog-test-helpers.js";
import type { ProviderId } from "./provider-catalog-types.js";
import { checkProviderKey } from "./provider-key-check.js";

const URLS: Readonly<Record<ProviderId, string>> = {
  deepseek: "https://api.deepseek.com/user/balance",
  minimax: "https://api.minimax.io/v1/models",
  neuraldeep: "https://api.neuraldeep.ru/v1/models",
  "opencode-go": "https://opencode.ai/inference/go/v1/usage",
  openrouter: "https://openrouter.ai/api/v1/key",
};

function check(providerId: ProviderId, body: unknown, status = 200) {
  return checkProviderKey({
    apiKey: "secret",
    fetch: createRoutedFetch({ [URLS[providerId]]: jsonResponse(body, status) }),
    providerId,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
}

describe("checkProviderKey", () => {
  it.each(Object.keys(URLS) as ProviderId[])("rejects a wrong %s key", async (providerId) => {
    await expect(check(providerId, { error: { message: "invalid" } }, 401)).rejects.toMatchObject({
      code: "AGENT_PROVIDER_KEY_REJECTED",
    });
  });

  it.each<[string, ProviderId, unknown, unknown]>([
    ["a balance", "deepseek", { balance_infos: [], is_available: true }, { kind: "accepted" }],
    ["an empty balance", "deepseek", { is_available: false }, { kind: "no-money" }],
    ["an uncapped paid key", "openrouter", { data: { is_free_tier: false, limit_remaining: null } }, { kind: "accepted" }],
    ["an account that never paid", "openrouter", { data: { is_free_tier: true, limit_remaining: null } }, { kind: "never-paid" }],
    [
      "a spent key cap",
      "openrouter",
      { data: { effective_budget: { resets_at: "2026-12-28T00:00:00.000Z" }, is_free_tier: false, limit_remaining: 0 } },
      { kind: "limit-reached", resetsAt: new Date("2026-12-28T00:00:00.000Z") },
    ],
    ["free limits", "opencode-go", { usage: { rolling: { status: "ok" } } }, { kind: "accepted" }],
    [
      "two used up windows",
      "opencode-go",
      {
        usage: {
          monthly: { status: "ok" },
          rolling: { resetsAt: "2026-12-24T15:00:00.000Z", status: "rate-limited" },
          weekly: { resetsAt: "2026-12-28T00:00:00.000Z", status: "rate-limited" },
        },
      },
      { kind: "limit-reached", resetsAt: new Date("2026-12-28T00:00:00.000Z") },
    ],
    ["a window without a date", "opencode-go", { usage: { weekly: { status: "rate-limited" } } }, { kind: "limit-reached", resetsAt: null }],
    ["a new format", "openrouter", { renamed: {} }, { kind: "accepted" }],
    ["a model list", "neuraldeep", { data: [] }, { kind: "accepted" }],
  ])("understands %s", async (_case, providerId, body, standing) => {
    await expect(check(providerId, body)).resolves.toEqual(standing);
  });

  it("says when the key is fine but Go is not paid for", async () => {
    await expect(check("opencode-go", { error: { message: "OpenCode Go subscription required." } }, 403))
      .rejects.toMatchObject({ code: "AGENT_PROVIDER_ACCESS_DENIED" });
  });
});
