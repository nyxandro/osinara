/**
 * Model and voice conversation tests.
 *
 * Constructs covered:
 * - `runModelSetup`: the straight path, and the way back from every failure without ending the program.
 * - `runVoiceSetup`: skipping, a wrong key, and a service that does not answer.
 */
import { describe, expect, it, vi } from "vitest";

import { InstallerError } from "./errors.js";
import { catalogModel, installerFailure, scriptedConversation } from "./model-setup-test-helpers.js";
import { runModelSetup, runVoiceSetup, type ModelSetupDependencies } from "./model-setup.js";

const one = catalogModel();
const two = catalogModel({ displayName: "Model Two", id: "vendor/two" });
const KEY_REJECTED = "AGENT_PROVIDER_KEY_REJECTED";
const NETWORK_FAILED = "AGENT_PROVIDER_NETWORK_FAILED";

function talk(answers: readonly string[], live: Partial<Pick<ModelSetupDependencies, "checkKey" | "listModels" | "validateModel">> = {}) {
  const conversation = scriptedConversation(answers);
  const checkKey = vi.fn<ModelSetupDependencies["checkKey"]>(live.checkKey ?? (async () => ({ kind: "accepted" })));
  const listModels = vi.fn<ModelSetupDependencies["listModels"]>(live.listModels ?? (async () => [one, two]));
  const validateModel = vi.fn<ModelSetupDependencies["validateModel"]>(live.validateModel ?? (async () => undefined));
  return {
    checkKey,
    conversation,
    listModels,
    result: runModelSetup({ ...conversation.dependencies, checkKey, listModels, validateModel }),
    validateModel,
  };
}

/** Fails with each code in turn, then succeeds. */
function failing<T>(codes: readonly string[], result: T): () => Promise<T> {
  const queue = [...codes];
  return async () => {
    const code = queue.shift();
    if (code !== undefined) throw installerFailure(code);
    return result;
  };
}

describe("runModelSetup", () => {
  it("returns the answers that were checked together", async () => {
    const { conversation, result, validateModel } = talk(["openrouter", "sk-good", "vendor/two"]);

    await expect(result).resolves.toEqual({
      apiKey: "sk-good",
      model: two,
      provider: "openrouter",
      reasoning: null,
      reasoningSelection: "unavailable",
    });
    expect(validateModel).toHaveBeenCalledExactlyOnceWith("openrouter", "sk-good", two, null);
    expect(conversation.redacted).toContain("sk-good");
    expect(conversation.unusedAnswers()).toEqual([]);
  });

  it.each(["openrouter", "deepseek", "neuraldeep", "opencode-go", "minimax"])(
    "tells where the %s key is and where to pay before asking for it",
    async (provider) => {
      const conversation = scriptedConversation([provider]);

      await expect(runModelSetup({
        ...conversation.dependencies,
        checkKey: vi.fn(),
        listModels: vi.fn(),
        validateModel: vi.fn(),
      })).rejects.toThrow("Unexpected question");
      expect(conversation.asked.at(-1)?.kind).toBe("secret");
      expect(conversation.shown.join("\n").match(/https:\/\//gu)?.length).toBeGreaterThanOrEqual(2);
    },
  );

  it("asks for the key again until the provider recognises it", async () => {
    const { checkKey, conversation, listModels, result } = talk(
      ["deepseek", "ключ с пробелом", "sk-'quoted", "sk-wrong", "sk-good", "vendor/one"],
      { checkKey: async (_provider, key) => {
        if (key === "sk-wrong") throw installerFailure(KEY_REJECTED);
        return { kind: "accepted" };
      } },
    );

    await expect(result).resolves.toMatchObject({ apiKey: "sk-good" });
    expect(conversation.remarks).toHaveLength(3);
    // A key that cannot be one is not sent anywhere.
    expect(checkKey.mock.calls.map(([, key]) => key)).toEqual(["sk-wrong", "sk-good"]);
    expect(listModels).toHaveBeenCalledExactlyOnceWith("deepseek", "sk-good");
  });

  it("does not blame the key for a broken network", async () => {
    const { conversation, result } = talk(["deepseek", "sk-good", "", "vendor/one"], {
      checkKey: failing([NETWORK_FAILED], { kind: "accepted" as const }),
    });

    await expect(result).resolves.toMatchObject({ apiKey: "sk-good" });
    expect(conversation.remarks).toEqual([]);
    expect(conversation.failures).toEqual([NETWORK_FAILED]);
    expect(conversation.asked.filter(({ kind }) => kind === "secret")).toHaveLength(1);
  });

  it.each([
    [{ kind: "no-money" }, "https://platform.deepseek.com/top_up"],
    [{ kind: "never-paid" }, "https://platform.deepseek.com/top_up"],
    [{ kind: "limit-reached", resetsAt: new Date("2026-12-28T00:00:00Z") }, "28 декабря 2026"],
    [{ kind: "limit-reached", resetsAt: null }, "лимит"],
  ] as const)("lets the person decide when the key is fine but %j", async (standing, words) => {
    const { conversation, result } = talk(["deepseek", "sk-good", "continue", "vendor/one"], { checkKey: async () => standing });

    await expect(result).resolves.toMatchObject({ apiKey: "sk-good" });
    expect(conversation.shown.join("\n")).toContain(words);
  });

  it("checks the balance again after a top-up", async () => {
    const standings = [{ kind: "no-money" }, { kind: "accepted" }] as const;
    let call = 0;
    const { checkKey, result } = talk(["deepseek", "sk-good", "retry", "vendor/one"], {
      checkKey: async () => standings[call++]!,
    });

    await expect(result).resolves.toMatchObject({ apiKey: "sk-good" });
    expect(checkKey).toHaveBeenCalledTimes(2);
  });

  it("changes the provider when its list cannot be used", async () => {
    const { conversation, result } = talk(
      ["minimax", "sk-first", "", "openrouter", "sk-second", "vendor/one"],
      { listModels: failing(["AGENT_PROVIDER_CATALOG_NO_SUITABLE_MODELS"], [one, two]) },
    );

    await expect(result).resolves.toMatchObject({ apiKey: "sk-second", provider: "openrouter" });
    expect(conversation.asked[2]?.defaultValue).toBe("provider");
  });

  it.each([
    ["AGENT_PROVIDER_UNAVAILABLE", "retry"],
    ["AGENT_PROVIDER_NO_MONEY", "retry"],
    [NETWORK_FAILED, "retry"],
    ["AGENT_PROVIDER_SMOKE_TOOL_NOT_CALLED", "retry"],
    ["AGENT_PROVIDER_ACCESS_DENIED", "model"],
    ["AGENT_PROVIDER_MODEL_NOT_FOUND", "model"],
    [KEY_REJECTED, "key"],
  ])("after %s suggests %s and offers every way out", async (code, suggested) => {
    const { conversation, result } = talk(["openrouter", "sk-good", "vendor/one", "retry"], {
      validateModel: failing([code], undefined),
    });

    await expect(result).resolves.toMatchObject({ model: one });
    expect(conversation.failures).toEqual([code]);
    expect(conversation.asked.at(-1)).toEqual({
      defaultValue: suggested,
      kind: "select",
      options: ["retry", "model", "key", "provider"],
    });
  });

  it("takes another model, another key and another provider in one conversation", async () => {
    const { listModels, result, validateModel } = talk([
      "openrouter", "sk-first", "vendor/one",
      "model", "vendor/two",
      "key", "sk-second", "vendor/one",
      "provider", "deepseek", "sk-third", "vendor/two",
    ], { validateModel: failing(["AGENT_PROVIDER_MODEL_NOT_FOUND", KEY_REJECTED, "AGENT_PROVIDER_BUSY"], undefined) });

    await expect(result).resolves.toMatchObject({ apiKey: "sk-third", model: two, provider: "deepseek" });
    expect(validateModel).toHaveBeenCalledTimes(4);
    expect(listModels.mock.calls).toEqual([["openrouter", "sk-first"], ["openrouter", "sk-second"], ["deepseek", "sk-third"]]);
  });

  it("goes back from the key question to the services without a key and without a check", async () => {
    const { checkKey, conversation, listModels, result } = talk(["minimax", "", "deepseek", "sk-good", "vendor/one"]);

    await expect(result).resolves.toMatchObject({ apiKey: "sk-good", provider: "deepseek" });
    expect(conversation.asked.slice(0, 4).map(({ kind }) => kind)).toEqual(["select", "secret", "select", "secret"]);
    expect(conversation.asked[2]?.options).toEqual(conversation.asked[0]?.options);
    expect(checkKey.mock.calls).toEqual([["deepseek", "sk-good"]]);
    expect(listModels.mock.calls).toEqual([["deepseek", "sk-good"]]);
    expect(conversation.failures).toEqual([]);
  });

  it("lets a service chosen by mistake go although it refuses every key", async () => {
    const { checkKey, result } = talk(["minimax", "sk-deepseek", "", "deepseek", "sk-deepseek", "vendor/one"], {
      checkKey: async (provider) => {
        if (provider === "minimax") throw installerFailure(KEY_REJECTED);
        return { kind: "accepted" };
      },
    });

    await expect(result).resolves.toMatchObject({ apiKey: "sk-deepseek", provider: "deepseek" });
    expect(checkKey.mock.calls).toEqual([["minimax", "sk-deepseek"], ["deepseek", "sk-deepseek"]]);
  });

  it("goes back to the services also when the key is asked for the second time", async () => {
    const { result, validateModel } = talk(
      ["openrouter", "sk-first", "vendor/one", "key", "", "deepseek", "sk-second", "vendor/two"],
      { validateModel: failing([KEY_REJECTED], undefined) },
    );

    await expect(result).resolves.toMatchObject({ apiKey: "sk-second", model: two, provider: "deepseek" });
    expect(validateModel.mock.calls.map(([provider, key]) => [provider, key]))
      .toEqual([["openrouter", "sk-first"], ["deepseek", "sk-second"]]);
  });

  it("does not offer another model when there is only one", async () => {
    const { conversation, result } = talk(["neuraldeep", "sk-good", "retry"], {
      listModels: async () => [one],
      validateModel: failing(["AGENT_PROVIDER_ACCESS_DENIED"], undefined),
    });

    await expect(result).resolves.toMatchObject({ model: one });
    expect(conversation.asked.at(-1)?.options).toEqual(["retry", "key", "provider"]);
  });

  it("shows even an unforeseen failure and goes on", async () => {
    let calls = 0;
    const { conversation, result } = talk(["openrouter", "sk-good", "vendor/one", ""], {
      validateModel: async () => {
        calls += 1;
        if (calls === 1) throw new RangeError("bug");
      },
    });

    await expect(result).resolves.toMatchObject({ model: one });
    expect(conversation.failures).toEqual(["OSINARA_CLI_OPERATION_FAILED"]);
  });

  it("ends when the person presses Ctrl+C", async () => {
    const conversation = scriptedConversation(["openrouter"]);
    const cancelled = new InstallerError("OSINARA_INSTALL_CANCELLED", "Ввод прерван");

    await expect(runModelSetup({
      ...conversation.dependencies,
      checkKey: vi.fn(),
      listModels: vi.fn(),
      prompts: { ...conversation.dependencies.prompts, secret: () => Promise.reject(cancelled) },
      validateModel: vi.fn(),
    })).rejects.toBe(cancelled);
  });
});

describe("runVoiceSetup", () => {
  function talkAboutVoice(answers: readonly string[], validateGroq: () => Promise<void> = async () => undefined) {
    const conversation = scriptedConversation(answers);
    return {
      conversation,
      result: runVoiceSetup({ ...conversation.dependencies, purpose: "install", validateGroq }),
    };
  }

  it("returns a checked key", async () => {
    const { conversation, result } = talkAboutVoice(["gsk_good"]);

    await expect(result).resolves.toBe("gsk_good");
    expect(conversation.shown.join("\n")).toContain("https://console.groq.com/keys");
  });

  it("is skipped with an empty answer", async () => {
    const validateGroq = vi.fn(async () => undefined);

    await expect(talkAboutVoice([""], validateGroq).result).resolves.toBeNull();
    expect(validateGroq).not.toHaveBeenCalled();
  });

  it("asks again after a wrong key", async () => {
    const { conversation, result } = talkAboutVoice(["gsk_wrong", "gsk_good"], failing([KEY_REJECTED], undefined));

    await expect(result).resolves.toBe("gsk_good");
    expect(conversation.remarks).toHaveLength(1);
  });

  it.each([
    ["checked again", ["gsk_good", "retry"], "gsk_good"],
    ["replaced", ["gsk_first", "key", "gsk_second"], "gsk_second"],
    ["given up", ["gsk_good", "skip"], null],
  ] as const)("lets the key be %s when Groq does not answer", async (_case, answers, expected) => {
    const { conversation, result } = talkAboutVoice(answers, failing([NETWORK_FAILED], undefined));

    await expect(result).resolves.toBe(expected);
    expect(conversation.failures).toEqual([NETWORK_FAILED]);
  });
});
