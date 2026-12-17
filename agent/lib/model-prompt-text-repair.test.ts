import type { LanguageModelV4CallOptions, LanguageModelV4Prompt } from "@ai-sdk/provider";
import { afterEach, describe, expect, it, vi } from "vitest";

import { repairPromptText } from "./model-prompt-text-repair.js";
import { createConfiguredLanguageModel } from "./model-transport.js";

const HALF_EMOJI = "\ud83d";

// A UTF-8 round trip turns an unpaired surrogate into U+FFFD: what the model hub could not encode (#612).
function survivesUtf8(text: string): boolean {
  return Buffer.from(text, "utf8").toString("utf8") === text;
}

function completion(): Response {
  return new Response(JSON.stringify({
    choices: [{ finish_reason: "stop", index: 0, message: { content: "Готово", role: "assistant" } }],
    created: 1, id: "completion-1", model: "test-model", object: "chat.completion",
    usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
  }), { headers: { "content-type": "application/json" }, status: 200 });
}

describe("repairPromptText", () => {
  it("returns a prompt of whole characters as it is", () => {
    const prompt: LanguageModelV4Prompt = [
      { role: "system", content: "правила 🚀" },
      { role: "user", content: [{ type: "text", text: "вопрос 🚀" }] },
    ];

    const repaired = repairPromptText(prompt);

    expect(repaired.prompt).toBe(prompt);
    expect(repaired.repairedStrings).toBe(0);
  });

  it("replaces half a character in every place of the prompt and leaves file bytes alone", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const prompt: LanguageModelV4Prompt = [
      { role: "system", content: `правила ${HALF_EMOJI}` },
      { role: "user", content: [
        { type: "text", text: `вопрос ${HALF_EMOJI}` },
        { type: "file", data: { type: "data", data: bytes }, mediaType: "image/png" },
      ] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "bash", input: { command: `echo ${HALF_EMOJI}` } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "bash", output: { type: "text", value: `[Truncated]\n\n${HALF_EMOJI}` } }] },
    ];

    const { prompt: repaired, repairedPaths, repairedStrings } = repairPromptText(prompt);

    expect(repairedStrings).toBe(4);
    expect(repairedPaths).toEqual(["[0].content", "[1].content[0].text", "[2].content[0].input.command"]);
    expect(survivesUtf8(JSON.stringify(repaired))).toBe(true);
    expect(JSON.stringify(repaired)).not.toMatch(/\\ud83d/i);
    expect(repaired[0]).toEqual({ role: "system", content: "правила �" });
    expect((repaired[1]!.content as { data?: { data: unknown } }[])[1]!.data!.data).toBe(bytes);
  });
});

describe("model requests", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never send half a character to the provider, and say in the log that one was replaced", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let body: { messages: { role: string; content: string }[] } | undefined;
    const model = createConfiguredLanguageModel({
      apiKey: "test",
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as typeof body;
        return completion();
      },
      maxOutputTokens: 100,
      modelId: "test-model",
      transport: { baseUrl: "https://model.invalid/v1", protocol: "openai-chat-completions", providerName: "test", reasoning: null },
    });

    await model.doGenerate({ prompt: [
      { role: "user", content: [{ type: "text", text: "покажи группу" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "list_group_history", input: {} }] },
      { role: "tool", content: [{
        type: "tool-result", toolCallId: "c1", toolName: "list_group_history",
        output: { type: "text", value: `[Truncated]\n\nтекст${HALF_EMOJI}` },
      }] },
    ] } as LanguageModelV4CallOptions);

    const toolMessage = body?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.content).toBe("[Truncated]\n\nтекст�");
    expect(survivesUtf8(toolMessage!.content)).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({
      code: "AGENT_MODEL_PROMPT_TEXT_REPAIRED",
      repaired: [{ path: "[2].content[0].output.value", role: "tool", toolName: "list_group_history" }],
      repairedStrings: 1,
    });
  });
});
