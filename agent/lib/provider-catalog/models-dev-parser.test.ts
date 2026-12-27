/**
 * Models.dev description parser tests.
 *
 * Constructs covered:
 * - Only live ids are read, each on its own.
 * - Reasoning options become choices only when the transport can express them; unknown ones are dropped.
 */
import { describe, expect, it } from "vitest";

import { parseModelsDevModels } from "./models-dev-parser.js";
import type { ProviderProtocol, ReasoningSelection } from "./provider-catalog-types.js";

const described = {
  limit: { context: 1_000_000, output: 384_000 },
  modalities: { input: ["text", "image", "video"], output: ["text"] },
  name: "Described Model",
  reasoning_options: [],
  tool_call: true,
};

function parse(models: Readonly<Record<string, unknown>>, protocol: ProviderProtocol = "anthropic-messages") {
  return parseModelsDevModels({ minimax: { models } }, "minimax", Object.keys(models), protocol);
}

describe("parseModelsDevModels", () => {
  it("describes a live model", () => {
    expect(parse({ "MiniMax-M4": described })).toEqual([{
      kind: "model",
      model: {
        contextWindowTokens: 1_000_000,
        defaultReasoningOption: null,
        displayName: "Described Model",
        id: "MiniMax-M4",
        maxOutputTokens: 128_000,
        protocol: "anthropic-messages",
        reasoningOptions: [],
        supportsImageInput: true,
        supportsTools: true,
      },
    }]);
  });

  it("ignores a malformed description of a model that is not live", () => {
    const results = parseModelsDevModels(
      { minimax: { models: { broken: { limit: "none" }, live: described } } },
      "minimax",
      ["live"],
      "anthropic-messages",
    );

    expect(results.map(({ kind }) => kind)).toEqual(["model"]);
  });

  it.each([
    ["cannot call tools", { ...described, tool_call: false }, "unsuitable"],
    ["reads no text", { ...described, modalities: { input: ["image"], output: ["text"] } }, "unsuitable"],
    ["has no output limit", { ...described, limit: { context: 1_000 } }, "unreadable"],
    ["is described by something else", "soon", "unreadable"],
  ])("skips a live model that %s", (_case, description, kind) => {
    expect(parse({ live: description, other: described })).toMatchObject([{ id: "live", kind }, { kind: "model" }]);
  });

  it("skips a live model the directory does not know yet", () => {
    expect(parseModelsDevModels({ minimax: { models: {} } }, "minimax", ["new"], "anthropic-messages"))
      .toEqual([{ id: "new", kind: "unsuitable" }]);
  });

  it.each<[string, unknown, ProviderProtocol, ReasoningSelection[]]>([
    ["something that is not a list of options", "soon", "openai-chat-completions", []],
    ["a switch on messages", [{ type: "toggle" }], "anthropic-messages", [{ type: "none" }, { mode: "adaptive", type: "enabled" }]],
    ["a switch on chat completions", [{ type: "toggle" }], "openai-chat-completions", [{ type: "none" }]],
    ["efforts on messages", [{ type: "effort", values: ["high"] }], "anthropic-messages", []],
    ["a budget", [{ max: 262_144, type: "budget_tokens" }], "anthropic-messages", []],
    [
      "unknown kinds and words",
      [{ type: "future-mode" }, { type: "effort", values: ["default", "low", "none"] }],
      "openai-chat-completions",
      [{ effort: "low", type: "effort" }, { type: "none" }],
    ],
  ])("translates %s", (_case, options, protocol, expected) => {
    expect(parse({ live: { ...described, reasoning_options: options } }, protocol))
      .toMatchObject([{ model: { reasoningOptions: expected } }]);
  });

  it.each([null, {}, { minimax: { models: [] } }])("refuses a directory without the provider: %j", (body) => {
    expect(() => parseModelsDevModels(body, "minimax", ["live"], "anthropic-messages")).toThrow(
      expect.objectContaining({ code: "AGENT_PROVIDER_METADATA_RESPONSE_INVALID" }),
    );
  });
});
