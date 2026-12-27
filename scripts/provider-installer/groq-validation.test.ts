/**
 * Groq voice credential validation tests.
 *
 * Constructs covered:
 * - `validateGroqVoiceCredential`: access to the transcription model, whatever the rest of the list is.
 * - A wrong key, a model that is not available, and an unreachable service are told apart.
 */
import { describe, expect, it, vi } from "vitest";

import { validateGroqVoiceCredential } from "./groq-validation.js";

const whisper = {
  active: true,
  context_window: 448,
  created: 1_728_413_088,
  id: "whisper-large-v3-turbo",
  object: "model",
  owned_by: "OpenAI",
};

function validate(answer: unknown, status = 200) {
  const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify(answer), { status }));
  return { fetch, result: validateGroqVoiceCredential({ apiKey: "groq-secret", fetch, timeoutMs: 10_000 }) };
}

describe("validateGroqVoiceCredential", () => {
  it("accepts a key that may use the transcription model", async () => {
    const { fetch, result } = validate({ data: [whisper], object: "list" });

    await expect(result).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith("https://api.groq.com/openai/v1/models", expect.objectContaining({
      headers: { authorization: "Bearer groq-secret" },
    }));
  });

  it("reads only the entry of our model", async () => {
    const others = [null, "new", { active: "soon", context_window: null, id: "other" }];

    await expect(validate({ data: [...others, { id: whisper.id, renamed: 1 }] }).result).resolves.toBeUndefined();
  });

  it.each([
    ["is absent", []],
    ["was retired", [{ ...whisper, active: false }]],
  ])("refuses a key when the model %s", async (_case, data) => {
    await expect(validate({ data }).result).rejects.toMatchObject({ code: "OSINARA_INSTALL_GROQ_MODEL_UNAVAILABLE" });
  });

  it.each([
    [{ error: { code: "invalid_api_key", message: "Invalid API Key" } }, 401, "AGENT_PROVIDER_KEY_REJECTED"],
    [{ error: { message: "Forbidden" } }, 403, "AGENT_PROVIDER_ACCESS_DENIED"],
    [{}, 503, "AGENT_PROVIDER_UNAVAILABLE"],
    [{ models: [] }, 200, "OSINARA_INSTALL_GROQ_VALIDATION_FAILED"],
  ])("tells %j with status %i apart", async (body, status, code) => {
    await expect(validate(body, status).result).rejects.toMatchObject({ code, hint: expect.any(String) });
  });

  it("keeps the cause of a broken connection and never shows the key", async () => {
    await expect(validateGroqVoiceCredential({
      apiKey: "groq-secret",
      fetch: vi.fn().mockRejectedValue(new TypeError("fetch failed")),
      timeoutMs: 10_000,
    })).rejects.toMatchObject({
      cause: expect.any(Error),
      code: "AGENT_PROVIDER_NETWORK_FAILED",
      message: expect.not.stringContaining("groq-secret"),
    });
  });
});
