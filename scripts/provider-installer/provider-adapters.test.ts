/**
 * Provider installer adapter tests.
 *
 * Constructs covered:
 * - `createProviderAdapters`: binds the live key, catalog and model checks to installer contracts.
 * - What goes to the install log instead of the screen.
 * - Error translation: codes and words survive, the cause stays, the next action is added.
 */
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../../agent/lib/app-error.js";
import type { ModelProviderConfig } from "../../agent/lib/model-provider-config-schema.js";
import type { InstallLog } from "./contracts.js";
import { InstallerError } from "./errors.js";
import { catalogModel } from "./model-setup-test-helpers.js";
import { createProviderAdapters, type ProviderAdapterDependencies } from "./provider-adapters.js";

const model = catalogModel({ reasoningOptions: [{ effort: "high", type: "effort" }] });
const high = { effort: "high", type: "effort" } as const;

function adapters(overrides: Partial<ProviderAdapterDependencies> = {}) {
  const write = vi.fn<InstallLog["write"]>();
  const fetch = vi.fn();
  return {
    fetch,
    write,
    ...createProviderAdapters({
      catalogTimeoutMs: 10_000,
      checkProviderKey: vi.fn(),
      fetch,
      fetchProviderCatalog: vi.fn(),
      log: { path: "/tmp/test.log", redact: () => undefined, write },
      smokeTimeoutMs: 90_000,
      validateModelProviderSmoke: vi.fn(),
      ...overrides,
    }),
  };
}

describe("createProviderAdapters", () => {
  it("loads the catalog and names unreadable entries in the log", async () => {
    const { fetch, listModels, write } = adapters({
      fetchProviderCatalog: async ({ onSkipped, ...options }) => {
        expect(options).toEqual({ apiKey: "provider-key", fetch: expect.any(Function), providerId: "deepseek", timeoutMs: 10_000 });
        onSkipped?.([{ id: "new-format", kind: "unreadable" }, { id: "embedding", kind: "unsuitable" }]);
        return [model];
      },
    });

    await expect(listModels("deepseek", "provider-key")).resolves.toEqual([model]);
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      provider: "deepseek",
      unreadable: ["new-format"],
      unsuitable: 1,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks the exact configuration the agent will get and keeps its records off the screen", async () => {
    const validateModelProviderSmoke = vi.fn<NonNullable<ProviderAdapterDependencies["validateModelProviderSmoke"]>>(
      async ({ log }) => log?.({ code: "AGENT_MODEL_CALL_METRICS" }),
    );
    const { validateModel, write } = adapters({ validateModelProviderSmoke });

    await validateModel("deepseek", "provider-key", model, high);

    expect(validateModelProviderSmoke).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: "provider-key",
      config: expect.objectContaining({
        provider: "deepseek",
        schemaVersion: 4,
        voice: { enabled: false },
      }) as ModelProviderConfig,
      timeoutMs: 90_000,
    }));
    expect(write).toHaveBeenCalledWith(expect.any(String), { code: "AGENT_MODEL_CALL_METRICS" });
  });

  it("sends the SDK's own remarks to the log", () => {
    const { write } = adapters();

    expect(globalThis.AI_SDK_LOG_WARNINGS).toBeTypeOf("function");
    (globalThis.AI_SDK_LOG_WARNINGS as (options: object) => void)({ model: "vendor/one", warnings: [] });
    expect(write).toHaveBeenCalledWith(expect.any(String), { model: "vendor/one", warnings: [] });
  });

  it("keeps the reason of a refusal and adds what to do", async () => {
    const refusal = new AppError("AGENT_PROVIDER_NO_MONEY", "На счёте DeepSeek не хватает денег");
    const { checkKey, listModels, validateModel } = adapters({
      checkProviderKey: () => Promise.reject(refusal),
      fetchProviderCatalog: () => Promise.reject(refusal),
      validateModelProviderSmoke: () => Promise.reject(refusal),
    });

    for (const call of [
      () => checkKey("deepseek", "key"),
      () => listModels("deepseek", "key"),
      () => validateModel("deepseek", "key", model, high),
    ]) {
      const error = await call().then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(InstallerError);
      expect(error).toMatchObject({
        cause: refusal,
        code: "AGENT_PROVIDER_NO_MONEY",
        explanation: "На счёте DeepSeek не хватает денег",
        hint: expect.stringContaining("https://platform.deepseek.com/top_up"),
      });
    }
  });

  it("does not show the text of an unforeseen error but keeps it as the cause", async () => {
    const bug = new Error("internal provider details");
    const { validateModel } = adapters({ validateModelProviderSmoke: () => Promise.reject(bug) });

    await expect(validateModel("deepseek", "key", model, high)).rejects.toMatchObject({
      cause: bug,
      code: "OSINARA_INSTALL_MODEL_SMOKE_FAILED",
      message: expect.not.stringContaining("internal provider details"),
    });
  });
});
