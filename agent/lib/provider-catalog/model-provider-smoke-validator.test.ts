/**
 * Configured model smoke validator tests.
 *
 * Constructs covered:
 * - `validateModelProviderSmoke`: a tool call and an answer after it, through the real transport.
 * - The requests are the kind the agent sends: no forced tool, no retries, bounded.
 * - Every failure has its own reason; technical records never reach the process console.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildModelProviderConfig } from "./model-provider-config-builder.js";
import { validateModelProviderSmoke } from "./model-provider-smoke-validator.js";
import type { ProviderCatalogModel, ProviderId } from "./provider-catalog.js";

const model: ProviderCatalogModel = {
  contextWindowTokens: 64_000,
  defaultReasoningOption: null,
  displayName: "OpenRouter model",
  id: "provider/model",
  maxOutputTokens: 8_000,
  protocol: "openai-chat-completions",
  reasoningOptions: [{ type: "none" }],
  supportsImageInput: false,
  supportsTools: true,
};

function completion(message: Record<string, unknown>, finishReason: string): Response {
  return new Response(JSON.stringify({
    choices: [{ finish_reason: finishReason, index: 0, message }],
    created: 1,
    id: "smoke-completion",
    model: model.id,
    object: "chat.completion",
    usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
  }), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
}

function anthropicMessage(content: unknown[], stopReason: string): Response {
  return new Response(JSON.stringify({
    content,
    id: "smoke-message",
    model: model.id,
    role: "assistant",
    stop_reason: stopReason,
    stop_sequence: null,
    type: "message",
    usage: { input_tokens: 1, output_tokens: 1 },
  }), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
}

const toolCall = completion({
  content: null,
  role: "assistant",
  tool_calls: [{
    function: {
      arguments: JSON.stringify({ value: "OSINARA_MODEL_PROVIDER_SMOKE_READY" }),
      name: "confirm_model_provider",
    },
    id: "smoke-call-1",
    type: "function",
  }],
}, "tool_calls");

function answer(content: string, finishReason = "stop"): Response {
  return completion({ content, role: "assistant" }, finishReason);
}

function failure(status: number, body: unknown = { error: { message: "refused" } }): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status });
}

/** Answers the requests in order and records what was sent. */
function provider(responses: readonly Response[]) {
  const requests: Array<{ body: Record<string, unknown>; signal: AbortSignal | null }> = [];
  const queue = responses.map((response) => response.clone());
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push({
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      signal: init?.signal ?? null,
    });
    const response = queue.shift();
    if (!response) throw new Error("Unexpected smoke request");
    return response;
  };
  return { fetch, requests };
}

function smoke(
  responses: readonly Response[],
  options: { readonly log?: (record: Record<string, unknown>) => void; readonly providerId?: ProviderId } = {},
) {
  const { fetch, requests } = provider(responses);
  const providerId = options.providerId ?? "openrouter";
  const catalogModel = providerId === "neuraldeep" ? { ...model, reasoningOptions: [] } : model;
  const config = buildModelProviderConfig(
    providerId,
    catalogModel,
    providerId === "neuraldeep" ? null : { type: "none" },
    false,
  );
  return {
    done: validateModelProviderSmoke({
      apiKey: "provider-secret",
      config,
      fetch,
      log: options.log ?? (() => undefined),
      timeoutMs: 2_000,
    }),
    requests,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("validateModelProviderSmoke", () => {
  it("passes after a tool call and an answer, asking the way the agent does", async () => {
    const { done, requests } = smoke([toolCall, answer("OSINARA_MODEL_PROVIDER_SMOKE_OK")]);

    await expect(done).resolves.toBeUndefined();
    expect(requests).toHaveLength(2);
    // A forced or forbidden tool is refused by several providers and never used by the agent.
    expect(requests.map(({ body }) => body.tool_choice ?? "auto")).toEqual(["auto", "auto"]);
    expect(requests.every(({ signal }) => signal instanceof AbortSignal)).toBe(true);
  });

  it.each(["\n**OSINARA_MODEL_PROVIDER_SMOKE_OK**\n", "Done: `OSINARA_MODEL_PROVIDER_SMOKE_OK`."])(
    "accepts the phrase inside the model's own formatting: %j",
    async (text) => {
      await expect(smoke([toolCall, answer(text)]).done).resolves.toBeUndefined();
    },
  );

  it("runs the same handshake through a direct Anthropic OpenCode Go gateway", async () => {
    const { fetch, requests } = provider([
      anthropicMessage([{
        id: "smoke-call-1",
        input: { value: "OSINARA_MODEL_PROVIDER_SMOKE_READY" },
        name: "confirm_model_provider",
        type: "tool_use",
      }], "tool_use"),
      anthropicMessage([{ text: "OSINARA_MODEL_PROVIDER_SMOKE_OK", type: "text" }], "end_turn"),
    ]);
    const config = buildModelProviderConfig(
      "opencode-go",
      { ...model, id: "any-model", protocol: "anthropic-messages" },
      { type: "none" },
      false,
    );

    await expect(validateModelProviderSmoke({
      apiKey: "provider-secret",
      config,
      fetch,
      log: () => undefined,
      timeoutMs: 2_000,
    })).resolves.toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests[0]?.body.tool_choice).toMatchObject({ type: "auto" });
  });

  it.each<[string, readonly Response[], string]>([
    ["never calls the tool", [answer("OSINARA_MODEL_PROVIDER_SMOKE_OK")], "AGENT_PROVIDER_SMOKE_TOOL_NOT_CALLED"],
    ["ignores the request after the tool", [toolCall, answer("Almost ready")], "AGENT_PROVIDER_SMOKE_ANSWER_INVALID"],
    ["spends the whole answer on thinking", [answer("", "length")], "AGENT_PROVIDER_SMOKE_ANSWER_INCOMPLETE"],
    ["is behind a wrong key", [failure(401)], "AGENT_PROVIDER_KEY_REJECTED"],
    ["costs more than the balance", [failure(402)], "AGENT_PROVIDER_NO_MONEY"],
    ["is not allowed", [failure(403)], "AGENT_PROVIDER_ACCESS_DENIED"],
    ["is gone", [failure(404)], "AGENT_PROVIDER_MODEL_NOT_FOUND"],
    ["refuses the request", [failure(400)], "AGENT_PROVIDER_REQUEST_REJECTED"],
    ["is out of requests", [failure(429)], "AGENT_PROVIDER_BUSY"],
    ["is overloaded after the tool", [toolCall, failure(503)], "AGENT_PROVIDER_UNAVAILABLE"],
    [
      "refuses inside a successful answer",
      [failure(200, { error: { code: 402, message: "Insufficient credits" } })],
      "AGENT_PROVIDER_NO_MONEY",
    ],
  ])("names the reason when the model %s", async (_case, responses, code) => {
    await expect(smoke(responses).done).rejects.toMatchObject({ code });
  });

  it("does not blame an accepted NeuralDeep key for a model outside the plan", async () => {
    await expect(smoke([failure(401)], { providerId: "neuraldeep" }).done).rejects.toMatchObject({
      code: "AGENT_PROVIDER_ACCESS_DENIED",
    });
  });

  it.each<[string, () => Promise<Response>, string]>([
    ["the connection breaks", () => Promise.reject(new TypeError("fetch failed", { cause: new Error("ECONNRESET") })), "AGENT_PROVIDER_NETWORK_FAILED"],
    ["the connection breaks without a cause", () => Promise.reject(new TypeError("fetch failed")), "AGENT_PROVIDER_NETWORK_FAILED"],
    ["something unforeseen happens", () => Promise.reject(new RangeError("bug")), "AGENT_PROVIDER_SMOKE_FAILED"],
  ])("names the reason when %s", async (_case, fetch, code) => {
    await expect(validateModelProviderSmoke({
      apiKey: "provider-secret",
      config: buildModelProviderConfig("openrouter", model, { type: "none" }, false),
      fetch,
      log: () => undefined,
      timeoutMs: 2_000,
    })).rejects.toMatchObject({ cause: expect.any(Error), code });
  });

  it("stops at the deadline", async () => {
    await expect(validateModelProviderSmoke({
      apiKey: "provider-secret",
      config: buildModelProviderConfig("openrouter", model, { type: "none" }, false),
      fetch: (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
      }),
      log: () => undefined,
      timeoutMs: 20,
    })).rejects.toMatchObject({ code: "AGENT_PROVIDER_TIMEOUT" });
  });

  it("hands every technical record to the log instead of the terminal", async () => {
    const written = [vi.spyOn(console, "info"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
    const records: Array<Record<string, unknown>> = [];

    await smoke([toolCall, failure(503)], { log: (record) => records.push(record) }).done.catch(() => undefined);

    expect(records.map(({ code }) => code)).toEqual([
      "AGENT_MODEL_CALL_METRICS",
      "AGENT_MODEL_TRANSIENT_RESPONSE",
      "AGENT_MODEL_CALL_METRICS",
    ]);
    for (const output of written) expect(output).not.toHaveBeenCalled();
  });

  it.each([0, 120_001, 1.5])("rejects an unbounded timeout value %s", async (timeoutMs) => {
    await expect(validateModelProviderSmoke({
      apiKey: "provider-secret",
      config: buildModelProviderConfig("openrouter", model, { type: "none" }, false),
      fetch: vi.fn(),
      timeoutMs,
    })).rejects.toMatchObject({ code: "AGENT_PROVIDER_SMOKE_TIMEOUT_INVALID" });
  });
});
