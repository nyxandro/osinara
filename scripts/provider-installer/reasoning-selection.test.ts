/**
 * Structured reasoning prompt contract tests.
 *
 * Constructs covered:
 * - `encodeReasoningSelection`: stable string IDs for terminal prompt values.
 * - `decodeReasoningSelection`: strict reconstruction of the structured catalog contract.
 * - `reasoningSelectionLabel`: a Russian label of its own for every supported selection.
 * - `chooseReasoning`: when the question is asked and which answer is suggested.
 */
import { describe, expect, it } from "vitest";

import {
  chooseReasoning,
  decodeReasoningSelection,
  encodeReasoningSelection,
  reasoningSelectionLabel,
} from "./reasoning-selection.js";
import type { ReasoningSelection } from "./contracts.js";
import { catalogModel, scriptedConversation } from "./model-setup-test-helpers.js";

const selections: readonly ReasoningSelection[] = [
  { type: "none" },
  { effort: "max", type: "effort" },
  { effort: "xhigh", type: "effort" },
  { effort: "high", type: "effort" },
  { effort: "medium", type: "effort" },
  { effort: "low", type: "effort" },
  { effort: "minimal", type: "effort" },
  { mode: "adaptive", type: "enabled" },
  { mode: "enabled", type: "enabled" },
];

describe("provider installer reasoning selections", () => {
  it("round-trips every structured option through a unique stable string ID", () => {
    const ids = selections.map(encodeReasoningSelection);

    expect(new Set(ids).size).toBe(selections.length);
    expect(ids).toEqual([
      "none",
      "effort:max",
      "effort:xhigh",
      "effort:high",
      "effort:medium",
      "effort:low",
      "effort:minimal",
      "enabled:adaptive",
      "enabled:enabled",
    ]);
    expect(ids.map(decodeReasoningSelection)).toEqual(selections);
  });

  it("names every option in Russian and each in its own way", () => {
    const labels = selections.map(reasoningSelectionLabel);

    expect(new Set(labels).size).toBe(selections.length);
    for (const label of labels) expect(label).toMatch(/^[А-ЯЁ][а-яё, ]+$/u);
  });

  it.each(["", "high", "effort:none", "enabled:max", "enabled:adaptive:extra"])(
    "rejects malformed or unsupported prompt ID %s",
    (id) => {
      expect(() => decodeReasoningSelection(id)).toThrowError(
        /OSINARA_INSTALL_REASONING_SELECTION_INVALID/,
      );
    },
  );
});

describe("chooseReasoning", () => {
  const none = { type: "none" } as const;
  const low = { effort: "low", type: "effort" } as const;
  const high = { effort: "high", type: "effort" } as const;

  function choose(overrides: Parameters<typeof catalogModel>[0], answers: readonly string[] = []) {
    const { asked, dependencies } = scriptedConversation(answers);
    return { asked, result: chooseReasoning(catalogModel(overrides), dependencies.prompts) };
  }

  it("does not ask without a choice", async () => {
    await expect(choose({ reasoningOptions: [] }).result)
      .resolves.toEqual({ reasoning: null, reasoningSelection: "unavailable" });
    await expect(choose({ reasoningOptions: [high] }).result)
      .resolves.toEqual({ reasoning: high, reasoningSelection: "automatic-single" });
  });

  it.each([
    ["the provider's default", { defaultReasoningOption: high, reasoningOptions: [high, none, low] }, "effort:high"],
    ["no reasoning", { defaultReasoningOption: null, reasoningOptions: [high, none, low] }, "none"],
    ["nothing", { defaultReasoningOption: null, reasoningOptions: [high, low] }, undefined],
  ])("suggests %s", async (_case, overrides, defaultValue) => {
    const { asked, result } = choose(overrides, ["effort:low"]);

    await expect(result).resolves.toEqual({ reasoning: low, reasoningSelection: "explicit" });
    expect(asked).toMatchObject([{ defaultValue }]);
  });
});
