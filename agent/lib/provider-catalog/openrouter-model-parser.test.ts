/**
 * OpenRouter model catalog parser tests.
 *
 * Constructs covered:
 * - Which entries can run the agent: text, tools, chat completions, a known output limit.
 * - Limits, prices, notes, and reasoning choices read from the published fields.
 * - Unknown fields and values, which made the whole list unusable before 2026-12-24.
 * - Recommendations computed from the weekly order and the entries' own properties.
 */
import { describe, expect, it } from "vitest";

import { parseOpenRouterModels } from "./openrouter-model-parser.js";
import { openRouterEntry } from "./provider-catalog-test-helpers.js";
import type { ProviderCatalogModel } from "./provider-catalog-types.js";

function parseOne(overrides: Readonly<Record<string, unknown>>): ProviderCatalogModel {
  const [result] = parseOpenRouterModels([openRouterEntry(overrides)]);
  if (result?.kind !== "model") throw new Error(`The entry was skipped as ${result?.kind}`);
  return result.model;
}

function withReasoning(reasoning: unknown): ProviderCatalogModel {
  return parseOne({ reasoning, supported_parameters: ["tools", "reasoning"] });
}

describe("parseOpenRouterModels", () => {
  it("reads everything an installation and a choice need", () => {
    expect(parseOne({
      reasoning: {
        default_effort: "medium",
        default_enabled: true,
        mandatory: false,
        supported_efforts: ["high", "medium", "low"],
      },
      supported_parameters: ["tools", "tool_choice", "reasoning"],
    })).toEqual({
      contextWindowTokens: 200_000,
      defaultReasoningOption: { effort: "medium", type: "effort" },
      displayName: "Vendor: Agent Model",
      id: "vendor/agent-model",
      isRecommended: true,
      maxOutputTokens: 32_000,
      priceUsdPerMillionTokens: { input: expect.closeTo(0.15), output: expect.closeTo(0.6) },
      protocol: "openai-chat-completions",
      reasoningOptions: [
        { type: "none" },
        { effort: "high", type: "effort" },
        { effort: "medium", type: "effort" },
        { effort: "low", type: "effort" },
      ],
      supportsImageInput: true,
      supportsTools: true,
    });
  });

  it.each([
    ["no tools", { supported_parameters: ["reasoning"] }, "unsuitable"],
    ["no text input", { architecture: { input_modalities: ["image"], output_modalities: ["text"] } }, "unsuitable"],
    ["no text output", { architecture: { input_modalities: ["text"], output_modalities: ["image"] } }, "unsuitable"],
    ["only the Batch API", { endpoints: ["/api/v1/batches"], id: "vendor/agent-model:batch" }, "unsuitable"],
    ["no published output limit", { top_provider: { max_completion_tokens: null } }, "unsuitable"],
    ["no context length", { context_length: null }, "unreadable"],
    ["a zero output limit", { top_provider: { max_completion_tokens: 0 } }, "unreadable"],
    ["a fractional output limit", { top_provider: { max_completion_tokens: 1.5 } }, "unreadable"],
    ["a blank name", { name: "  " }, "unreadable"],
    ["renamed capabilities", { architecture: undefined }, "unreadable"],
  ])("skips an entry with %s", (_case, overrides, kind) => {
    expect(parseOpenRouterModels([openRouterEntry(overrides)])).toEqual([
      { id: (overrides as { id?: string }).id ?? "vendor/agent-model", kind },
    ]);
  });

  it("accepts entries of an answer without the endpoints field", () => {
    expect(parseOne({ endpoints: undefined }).id).toBe("vendor/agent-model");
  });

  it("takes the smaller of the model's and the serving provider's context", () => {
    expect(parseOne({
      context_length: 1_024_000,
      top_provider: { context_length: 262_144, max_completion_tokens: 32_000 },
    }).contextWindowTokens).toBe(262_144);
    expect(parseOne({
      top_provider: { context_length: null, max_completion_tokens: 32_000 },
    }).contextWindowTokens).toBe(200_000);
  });

  it("caps an upstream output limit at the canonical runtime maximum", () => {
    expect(parseOne({ top_provider: { max_completion_tokens: 384_000 } }).maxOutputTokens).toBe(128_000);
  });

  it("does not require fields the installer never uses", () => {
    expect(parseOne({ pricing: undefined, top_provider: { max_completion_tokens: 32_000 } }))
      .not.toHaveProperty("priceUsdPerMillionTokens");
  });

  it("shows no price for a router that charges for whatever it picks", () => {
    expect(parseOne({ pricing: { completion: "-1", prompt: "-1" } })).not.toHaveProperty("priceUsdPerMillionTokens");
  });

  it("marks free variants and models with a shutdown date", () => {
    expect(parseOne({ id: "vendor/agent-model:free", pricing: { completion: "0", prompt: "0" } })).toMatchObject({
      priceUsdPerMillionTokens: { input: 0, output: 0 },
      restriction: "free-daily-limit",
    });
    expect(parseOne({ expiration_date: "2027-01-28" }).expiresOn).toBe("2027-01-28");
  });

  describe("reasoning", () => {
    it("offers only provider efforts when reasoning is mandatory", () => {
      expect(withReasoning({ default_effort: "high", mandatory: true, supported_efforts: ["high", "low", "none"] }))
        .toMatchObject({
          defaultReasoningOption: { effort: "high", type: "effort" },
          reasoningOptions: [{ effort: "high", type: "effort" }, { effort: "low", type: "effort" }],
        });
    });

    it("uses none as the default only when metadata disables reasoning", () => {
      expect(withReasoning({ default_enabled: false, mandatory: false, supported_efforts: ["medium"] }))
        .toMatchObject({ defaultReasoningOption: { type: "none" } });
    });

    it("expands a null allowlist to every effort", () => {
      expect(withReasoning({ mandatory: false, supported_efforts: null }).reasoningOptions).toHaveLength(7);
    });

    it("keeps the model when an unknown field and an unknown effort appear", () => {
      expect(withReasoning({
        default_effort: "colossal",
        mandatory: true,
        persistent: true,
        supported_efforts: ["colossal", "medium"],
      })).toMatchObject({
        defaultReasoningOption: null,
        reasoningOptions: [{ effort: "medium", type: "effort" }],
      });
    });

    it.each([
      ["unreadable", { mandatory: "sometimes", supported_efforts: ["low"] }],
      ["without a list of efforts", { mandatory: false }],
      ["absent", undefined],
    ])("offers no control when metadata is %s", (_case, reasoning) => {
      expect(withReasoning(reasoning)).toMatchObject({ defaultReasoningOption: null, reasoningOptions: [] });
    });

    it("offers no control when requests cannot carry it", () => {
      expect(parseOne({
        reasoning: { mandatory: false, supported_efforts: ["low"] },
        supported_parameters: ["tools", "include_reasoning"],
      }).reasoningOptions).toEqual([]);
    });
  });

  describe("recommendations", () => {
    function recommended(entries: readonly Record<string, unknown>[]): string[] {
      return parseOpenRouterModels(entries).flatMap((result) =>
        result.kind === "model" && result.model.isRecommended ? [result.model.id] : []);
    }

    it("takes the most popular model of each author, eight at most", () => {
      const entries = Array.from({ length: 10 }, (_value, author) => [
        openRouterEntry({ id: `author-${author}/first` }),
        openRouterEntry({ id: `author-${author}/second` }),
      ]).flat();

      expect(recommended(entries)).toEqual(Array.from({ length: 8 }, (_value, author) => `author-${author}/first`));
    });

    it.each([
      ["reads no images", { architecture: { input_modalities: ["text"], output_modalities: ["text"] } }],
      ["also draws", { architecture: { input_modalities: ["text", "image"], output_modalities: ["text", "image"] } }],
      ["has a small context", { context_length: 64_000 }],
      ["is about to be switched off", { expiration_date: "2027-01-28" }],
      ["is a variant", { id: "vendor/agent-model:free" }],
      ["is a moving alias", { id: "~vendor/agent-latest" }],
      ["is a router", { id: "openrouter/auto" }],
    ])("does not recommend a model that %s, but keeps it in the list", (_case, overrides) => {
      const entries = [openRouterEntry(overrides), openRouterEntry({ id: "other/model" })];

      expect(recommended(entries)).toEqual(["other/model"]);
      expect(parseOpenRouterModels(entries).every(({ kind }) => kind === "model")).toBe(true);
    });
  });
});
