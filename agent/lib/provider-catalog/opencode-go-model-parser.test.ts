/**
 * OpenCode Go model catalog parser tests.
 *
 * Constructs covered:
 * - Protocol taken from the live entry instead of a maintained list of ids.
 * - Traps of the live format: MIME modalities, a tighter input limit, entries without a description.
 * - Reasoning choices limited to what each transport can send.
 */
import { describe, expect, it } from "vitest";

import { parseOpenCodeGoModels } from "./opencode-go-model-parser.js";
import { openCodeGoEntry } from "./provider-catalog-test-helpers.js";
import type { ProviderCatalogModel } from "./provider-catalog-types.js";

function parseOne(overrides: Readonly<Record<string, unknown>>): ProviderCatalogModel {
  const [result] = parseOpenCodeGoModels([openCodeGoEntry(overrides)]);
  if (result?.kind !== "model") throw new Error(`The entry was skipped as ${result?.kind}`);
  return result.model;
}

function withReasoning(reasoning: unknown, api: string): ProviderCatalogModel {
  return parseOne({
    api: { [api]: {} },
    capabilities: { reasoning, tools: { supported: true } },
    recommended_api: api,
  });
}

describe("parseOpenCodeGoModels", () => {
  it("offers a model nobody has listed in this repository", () => {
    expect(parseOne({ id: "model-released-tomorrow", name: "Released Tomorrow" })).toEqual({
      contextWindowTokens: 1_000_000,
      defaultReasoningOption: null,
      displayName: "Released Tomorrow",
      id: "model-released-tomorrow",
      maxOutputTokens: 128_000,
      protocol: "openai-chat-completions",
      reasoningOptions: [],
      supportsImageInput: true,
      supportsTools: true,
    });
  });

  it.each([
    [{ api: { messages: {} }, recommended_api: "messages" }, "anthropic-messages"],
    [{ api: { "chat-completions": {}, messages: {} }, recommended_api: "messages" }, "anthropic-messages"],
    [{ api: { "chat-completions": {}, responses: {} }, recommended_api: "responses" }, "openai-chat-completions"],
    [{ api: { messages: {} }, recommended_api: undefined }, "anthropic-messages"],
  ])("reads the protocol from %j", (overrides, protocol) => {
    expect(parseOne(overrides).protocol).toBe(protocol);
  });

  it.each([
    ["speaks only the Responses API", { api: { responses: {} }, recommended_api: "responses" }, "unsuitable"],
    ["cannot call tools", { capabilities: { tools: { supported: false } } }, "unsuitable"],
    ["is an embedding", { api: { embeddings: {} }, limit: { context: 8_192, output: 0 } }, "unsuitable"],
    ["answers only inside OpenCode", { id: "go-model-free" }, "unsuitable"],
    ["has a broken limit", { limit: { context: "1M", output: 1 } }, "unreadable"],
    ["came without a description", { api: undefined, capabilities: undefined, limit: undefined, modalities: undefined }, "unreadable"],
  ])("skips a model that %s", (_case, overrides, kind) => {
    expect(parseOpenCodeGoModels([openCodeGoEntry(overrides)])).toMatchObject([{ kind }]);
  });

  it("uses the limit of a request's input when it is tighter than the window", () => {
    expect(parseOne({ limit: { context: 1_048_576, input: 983_040, output: 65_536 } }).contextWindowTokens)
      .toBe(983_040);
  });

  it("sees image support only in image types", () => {
    expect(parseOne({ modalities: { input: ["text", "audio/wav"], output: ["text"] } }).supportsImageInput).toBe(false);
  });

  it("passes on the featured mark and the warning about training", () => {
    expect(parseOne({ go: { featured: true, training: true } })).toMatchObject({
      isRecommended: true,
      restriction: "trains-on-requests",
    });
  });

  it("offers efforts on chat completions and the switch on messages", () => {
    const reasoning = { default: { type: "effort", value: "high" }, effort: ["low", "high", "new"], supported: true, toggle: true };

    expect(withReasoning(reasoning, "chat-completions")).toMatchObject({
      defaultReasoningOption: { effort: "high", type: "effort" },
      reasoningOptions: [{ effort: "low", type: "effort" }, { effort: "high", type: "effort" }],
    });
    expect(withReasoning(reasoning, "messages")).toMatchObject({
      defaultReasoningOption: null,
      reasoningOptions: [{ type: "none" }, { mode: "adaptive", type: "enabled" }],
    });
    expect(withReasoning({ supported: true, toggle: true }, "chat-completions").reasoningOptions).toEqual([]);
  });
});
