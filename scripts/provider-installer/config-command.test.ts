/**
 * Interactive model configuration command tests.
 *
 * Constructs covered:
 * - `runInteractiveConfigCommand`: applies exactly what the conversation settled, and only then.
 */
import { describe, expect, it, vi } from "vitest";

import { runInteractiveConfigCommand, type ConfigCommandDependencies } from "./config-command.js";
import { catalogModel, installerFailure, scriptedConversation } from "./model-setup-test-helpers.js";

const model = catalogModel({ reasoningOptions: [{ type: "none" }, { effort: "high", type: "effort" }] });
const modelAnswers = ["openrouter", "model-key", "effort:high"];

function configure(answers: readonly string[], overrides: Partial<ConfigCommandDependencies> = {}) {
  const apply = vi.fn<ConfigCommandDependencies["apply"]>(async () => ({ primaryModelId: model.id }));
  return {
    apply,
    result: runInteractiveConfigCommand({
      ...scriptedConversation(answers).dependencies,
      apply,
      checkKey: async () => ({ kind: "accepted" }),
      listModels: async () => [model],
      validateGroq: async () => undefined,
      validateModel: async () => undefined,
      ...overrides,
    }),
  };
}

describe("runInteractiveConfigCommand", () => {
  it.each([
    ["with voice", "groq-key", { enabled: true, transcriptionModelId: "whisper-large-v3-turbo" }],
    ["without voice", "", { enabled: false }],
  ])("applies the checked model %s", async (_case, groqAnswer, voice) => {
    const { apply, result } = configure([...modelAnswers, groqAnswer]);

    await expect(result).resolves.toEqual({ primaryModelId: model.id });
    const input = apply.mock.calls[0]![0];
    expect(input.modelApiKey).toBe("model-key");
    expect(input.groqApiKey).toBe(groqAnswer === "" ? undefined : groqAnswer);
    expect(JSON.parse(input.configBytes.toString("utf8"))).toMatchObject({
      agent: { transport: { reasoning: { effort: "high" } } },
      provider: "openrouter",
      schemaVersion: 4,
      voice,
    });
  });

  it("changes nothing on the server until a model has answered", async () => {
    const { apply, result } = configure(modelAnswers, {
      validateModel: () => Promise.reject(installerFailure("AGENT_PROVIDER_NO_MONEY")),
    });

    await expect(result).rejects.toThrow("Unexpected question");
    expect(apply).not.toHaveBeenCalled();
  });
});
