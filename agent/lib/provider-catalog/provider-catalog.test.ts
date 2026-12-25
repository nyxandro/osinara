/**
 * Provider catalog boundary tests.
 *
 * Constructs covered:
 * - `fetchProviderCatalog`: endpoint, authentication, and the source of descriptions of each provider.
 * - When models.dev is needed at all, and what its failure means.
 * - The report of skipped entries.
 */
import { describe, expect, it, vi } from "vitest";

import { fetchProviderCatalog, type ProviderCatalogFetch, type ProviderId } from "./provider-catalog.js";
import type { SkippedCatalogEntry } from "./provider-catalog-types.js";
import {
  createFetch,
  createRoutedFetch,
  deepSeekEntry,
  jsonResponse,
  openCodeGoEntry,
  openRouterEntry,
  REQUEST_TIMEOUT_MS,
} from "./provider-catalog-test-helpers.js";

const DEEPSEEK_URL = "https://api.deepseek.com/models";
const MINIMAX_URL = "https://api.minimax.io/v1/models";
const MODELS_DEV_URL = "https://models.dev/api.json";
const NEURALDEEP_URL = "https://api.neuraldeep.ru/v1/models";

const description = {
  limit: { context: 1_000_000, output: 128_000 },
  modalities: { input: ["text"], output: ["text"] },
  name: "Described by models.dev",
  reasoning_options: [{ type: "toggle" }],
  tool_call: true,
};

function load(providerId: ProviderId, fetch: ProviderCatalogFetch, onSkipped?: (entries: readonly SkippedCatalogEntry[]) => void) {
  return fetchProviderCatalog({ apiKey: "secret", fetch, onSkipped, providerId, timeoutMs: REQUEST_TIMEOUT_MS });
}

describe("fetchProviderCatalog", () => {
  it.each(["deepseek", "minimax", "neuraldeep"] as const)(
    "requires a key before fetching the %s catalog",
    async (providerId) => {
      const fetch = createFetch(jsonResponse({ data: [] }));

      for (const apiKey of [undefined, "   "]) {
        await expect(fetchProviderCatalog({ apiKey, fetch, providerId, timeoutMs: REQUEST_TIMEOUT_MS }))
          .rejects.toMatchObject({ code: "AGENT_PROVIDER_CATALOG_AUTH_REQUIRED" });
      }
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("asks OpenRouter for the weekly order and keeps it", async () => {
    const fetch = createFetch(jsonResponse({
      data: [openRouterEntry({ id: "z/first" }), { broken: true }, openRouterEntry({ id: "a/second" })],
    }));
    const onSkipped = vi.fn();

    const models = await load("openrouter", fetch, onSkipped);

    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://openrouter.ai/api/v1/models?sort=top-weekly", {
      headers: { authorization: "Bearer secret" },
      method: "GET",
      signal: expect.any(AbortSignal),
    });
    expect(models.map(({ id }) => id)).toEqual(["z/first", "a/second"]);
    expect(onSkipped).toHaveBeenCalledExactlyOnceWith([{ id: "#1", kind: "unreadable" }]);
  });

  it("describes OpenCode Go models without models.dev and without a key", async () => {
    const fetch = createRoutedFetch({
      "https://opencode.ai/zen/go/v1/models": jsonResponse({ data: [openCodeGoEntry()], object: "list" }),
    });

    await expect(fetchProviderCatalog({ fetch, providerId: "opencode-go", timeoutMs: REQUEST_TIMEOUT_MS }))
      .resolves.toMatchObject([{ id: "go-model" }]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ headers: {} }));
  });

  it("takes the NeuralDeep context from the key's plan and offers only documented models", async () => {
    const fetch = createRoutedFetch({
      [NEURALDEEP_URL]: jsonResponse({
        data: [
          { id: "qwen3.8-27b", limit: { context: 46_112, context_model: 262_144, context_reason: "tier" } },
          { id: "qwen3.8-flash-next-ru" },
          { id: "embedding-only", owned_by: "neuraldeep" },
        ],
      }),
    });

    await expect(load("neuraldeep", fetch)).resolves.toMatchObject([
      { contextWindowTokens: 46_112, id: "qwen3.8-27b", supportsImageInput: true },
      { contextWindowTokens: 262_144, id: "qwen3.8-flash-next-ru", supportsImageInput: true },
    ]);
  });

  it("does not need models.dev when DeepSeek describes its models itself", async () => {
    const fetch = createRoutedFetch({ [DEEPSEEK_URL]: jsonResponse({ data: [deepSeekEntry()], object: "list" }) });

    await expect(load("deepseek", fetch)).resolves.toEqual([{
      contextWindowTokens: 1_048_576,
      defaultReasoningOption: { effort: "high", type: "effort" },
      displayName: "DeepSeek-V4.1-Flash",
      id: "deepseek-flash",
      maxOutputTokens: 128_000,
      protocol: "openai-chat-completions",
      reasoningOptions: [
        { type: "none" },
        { effort: "low", type: "effort" },
        { effort: "high", type: "effort" },
        { effort: "max", type: "effort" },
      ],
      supportsImageInput: true,
      supportsTools: true,
    }]);
  });

  it("asks models.dev about the DeepSeek models that came without limits", async () => {
    const fetch = createRoutedFetch({
      [DEEPSEEK_URL]: jsonResponse({ data: [{ id: "bare" }, deepSeekEntry(), { id: "unknown" }] }),
      [MODELS_DEV_URL]: jsonResponse({ deepseek: { models: { bare: description } } }),
    });
    const onSkipped = vi.fn();

    await expect(load("deepseek", fetch, onSkipped)).resolves.toMatchObject([
      { displayName: "Described by models.dev", id: "bare" },
      { id: "deepseek-flash" },
    ]);
    expect(onSkipped).toHaveBeenCalledWith([{ id: "unknown", kind: "unsuitable" }]);
  });

  it("lives without models.dev while DeepSeek described at least one model", async () => {
    const fetch = createRoutedFetch({
      [DEEPSEEK_URL]: jsonResponse({ data: [{ id: "bare" }, deepSeekEntry()] }),
      [MODELS_DEV_URL]: jsonResponse({}, 503),
    });

    await expect(load("deepseek", fetch)).resolves.toMatchObject([{ id: "deepseek-flash" }]);
  });

  it("describes MiniMax models from models.dev without sending it the key", async () => {
    const fetch = createRoutedFetch({
      [MINIMAX_URL]: jsonResponse({ data: [{ id: "MiniMax-M4" }, { id: "" }] }),
      [MODELS_DEV_URL]: jsonResponse({ minimax: { models: { "MiniMax-M4": description } } }),
    });
    const onSkipped = vi.fn();

    await expect(load("minimax", fetch, onSkipped)).resolves.toMatchObject([
      { id: "MiniMax-M4", protocol: "anthropic-messages" },
    ]);
    expect(fetch).toHaveBeenCalledWith(MODELS_DEV_URL, expect.objectContaining({ headers: {} }));
    expect(onSkipped).toHaveBeenCalledWith([{ id: "#1", kind: "unreadable" }]);
  });

  it.each<[string, Response, string]>([
    ["is down", jsonResponse({}, 503), "AGENT_PROVIDER_METADATA_UNAVAILABLE"],
    ["changed", jsonResponse({ minimax: { models: [] } }), "AGENT_PROVIDER_METADATA_RESPONSE_INVALID"],
  ])("says that models.dev %s when MiniMax cannot be described", async (_case, response, code) => {
    const fetch = createRoutedFetch({
      [MINIMAX_URL]: jsonResponse({ data: [{ id: "MiniMax-M4" }] }),
      [MODELS_DEV_URL]: response,
    });

    await expect(load("minimax", fetch)).rejects.toMatchObject({ code });
  });
});
