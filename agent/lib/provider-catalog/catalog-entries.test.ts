/**
 * Tests of what a provider's list becomes.
 *
 * Constructs covered:
 * - `collectCatalogModels`: repetitions, defaults outside the choices, the report of skipped entries,
 *   and which failure is named when nothing is left.
 * - Property: a model that was read stays in the list whatever its neighbours are.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../app-error.js";
import { collectCatalogModels, readCatalogEntries } from "./catalog-entries.js";
import { parseDeepSeekModels } from "./deepseek-model-parser.js";
import { parseModelsDevModels } from "./models-dev-parser.js";
import { parseNeuralDeepModels } from "./neuraldeep-models.js";
import { parseOpenCodeGoModels } from "./opencode-go-model-parser.js";
import { parseOpenRouterModels } from "./openrouter-model-parser.js";
import { deepSeekEntry, foreignEntries, openCodeGoEntry, openRouterEntry } from "./provider-catalog-test-helpers.js";
import type { CatalogEntryResult, ProviderCatalogModel } from "./provider-catalog-types.js";

const model: ProviderCatalogModel = {
  contextWindowTokens: 64_000,
  defaultReasoningOption: null,
  displayName: "Model",
  id: "vendor/model",
  maxOutputTokens: 8_000,
  protocol: "openai-chat-completions",
  reasoningOptions: [],
  supportsImageInput: false,
  supportsTools: true,
};

describe("collectCatalogModels", () => {
  it("keeps the first of two entries with one id", () => {
    const models = collectCatalogModels("openrouter", [
      { kind: "model", model },
      { kind: "model", model: { ...model, displayName: "Later duplicate" } },
    ]);

    expect(models.map(({ displayName }) => displayName)).toEqual(["Model"]);
  });

  it("drops repeated reasoning choices and a default that is not among them", () => {
    const [collected] = collectCatalogModels("openrouter", [{
      kind: "model",
      model: {
        ...model,
        defaultReasoningOption: { effort: "high", type: "effort" },
        reasoningOptions: [{ type: "none" }, { effort: "low", type: "effort" }, { type: "none" }],
      },
    }]);

    expect(collected).toMatchObject({
      defaultReasoningOption: null,
      reasoningOptions: [{ type: "none" }, { effort: "low", type: "effort" }],
    });
  });

  it("reports skipped entries even when the list is refused", () => {
    const onSkipped = vi.fn();
    const skipped = [{ id: "a", kind: "unreadable" }, { id: "b", kind: "unsuitable" }] as const;

    expect(() => collectCatalogModels("minimax", skipped, onSkipped)).toThrow(AppError);
    expect(onSkipped).toHaveBeenCalledWith(skipped);
  });

  it.each<[string, readonly CatalogEntryResult[], string]>([
    ["nothing could be read", [{ id: "a", kind: "unreadable" }], "AGENT_PROVIDER_CATALOG_FORMAT_CHANGED"],
    ["nothing suits", [{ id: "a", kind: "unsuitable" }], "AGENT_PROVIDER_CATALOG_NO_SUITABLE_MODELS"],
    ["the list is empty", [], "AGENT_PROVIDER_CATALOG_NO_SUITABLE_MODELS"],
  ])("names the reason when %s", (_case, results, code) => {
    expect(() => collectCatalogModels("openrouter", results)).toThrow(expect.objectContaining({ code }));
  });

  it.each([null, "models", [], { data: "models" }, { models: [] }])("refuses an answer that is not a list: %j", (body) => {
    expect(() => readCatalogEntries("deepseek", body)).toThrow(expect.objectContaining({
      code: "AGENT_PROVIDER_CATALOG_RESPONSE_INVALID",
    }));
  });
});

describe("one odd entry", () => {
  const modelsDevEntry = {
    limit: { context: 1_000_000, output: 128_000 },
    modalities: { input: ["text"], output: ["text"] },
    name: "Described",
    reasoning_options: [{ type: "toggle" }],
    tool_call: true,
  };
  const parsers: ReadonlyArray<{
    readonly entry: Record<string, unknown>;
    readonly name: string;
    readonly parse: (entries: readonly unknown[]) => ReadonlyArray<{ kind: string; model?: ProviderCatalogModel }>;
    readonly valid: (index: number) => Record<string, unknown>;
  }> = [
    { entry: openRouterEntry(), name: "OpenRouter", parse: parseOpenRouterModels, valid: (index) => openRouterEntry({ id: `valid/${index}` }) },
    { entry: openCodeGoEntry(), name: "OpenCode Go", parse: parseOpenCodeGoModels, valid: (index) => openCodeGoEntry({ id: `valid/${index}` }) },
    { entry: deepSeekEntry(), name: "DeepSeek", parse: parseDeepSeekModels, valid: (index) => deepSeekEntry({ id: `valid/${index}` }) },
    {
      entry: modelsDevEntry,
      name: "models.dev",
      parse: (entries) => parseModelsDevModels(
        { minimax: { models: Object.fromEntries(entries.map((entry, index) => [`valid/${index}`, entry])) } },
        "minimax",
        entries.map((_entry, index) => `valid/${index}`),
        "anthropic-messages",
      ),
      valid: () => modelsDevEntry,
    },
  ];

  it.each(parsers)("never hides the other $name models", ({ entry, parse, valid }) => {
    fc.assert(fc.property(
      fc.array(fc.oneof(fc.constant("valid" as const), foreignEntries(entry).map((value) => ({ value }))), { maxLength: 12 }),
      (slots) => {
        const entries = slots.map((slot, index) => slot === "valid" ? valid(index) : slot.value);
        const results = parse(entries);

        expect(results).toHaveLength(entries.length);
        slots.forEach((slot, index) => {
          const result = results[index]!;
          if (slot === "valid") expect(result.model?.id).toBe(`valid/${index}`);
          // Whatever a damaged entry turned into, it can never be a model the runtime would refuse.
          if (result.model) {
            expect(result.model.contextWindowTokens).toBeGreaterThan(0);
            expect(Number.isInteger(result.model.maxOutputTokens)).toBe(true);
          }
        });
      },
    ), {
      examples: [[["valid", { value: null }, "valid"]], [[{ value: { ...entry, name: "\u001b[2J" } }]]],
    });
  });

  it("keeps the NeuralDeep model next to entries without an id", () => {
    expect(parseNeuralDeepModels([null, { id: "qwen3.8-27b" }, { id: "unknown" }]).map(({ kind }) => kind))
      .toEqual(["unreadable", "model", "unsuitable"]);
  });
});
