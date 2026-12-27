/**
 * Live provider adapters for the interactive installer.
 *
 * Exports:
 * - `CheckProviderKey`: callback that examines a key right after it was typed.
 * - `ProviderAdapterDependencies`: explicit network, timeout, log, catalog, key and smoke dependencies.
 * - `createProviderAdapters`: creates the key, catalog and model check callbacks.
 *
 * Key constructs:
 * - Everything the screen does not show goes to the install log: skipped models, call metrics, SDK
 *   warnings.
 * - Schema-v4 config construction before the real provider smoke, so the checked request is the one the
 *   installed agent will send.
 * - Application errors become installer errors with the next action.
 */
import type { FetchFunction } from "@ai-sdk/provider-utils";

import { buildModelProviderConfig } from "../../agent/lib/provider-catalog/model-provider-config-builder.js";
import {
  validateModelProviderSmoke,
  type ModelProviderSmokeOptions,
} from "../../agent/lib/provider-catalog/model-provider-smoke-validator.js";
import {
  fetchProviderCatalog,
  type FetchProviderCatalogOptions,
  type ProviderCatalogModel,
  type SkippedCatalogEntry,
} from "../../agent/lib/provider-catalog/provider-catalog.js";
import {
  checkProviderKey,
  type ProviderKeyCheckOptions,
  type ProviderKeyStanding,
} from "../../agent/lib/provider-catalog/provider-key-check.js";
import type { InstallLog, ListModels, ModelProvider, ValidateModel } from "./contracts.js";
import { explainProviderError } from "./provider-guide.js";

export type CheckProviderKey = (provider: ModelProvider, apiKey: string) => Promise<ProviderKeyStanding>;

export interface ProviderAdapterDependencies {
  readonly catalogTimeoutMs: number;
  readonly checkProviderKey?: (options: ProviderKeyCheckOptions) => Promise<ProviderKeyStanding>;
  readonly fetch: FetchFunction;
  readonly fetchProviderCatalog?: (options: FetchProviderCatalogOptions) => Promise<ProviderCatalogModel[]>;
  readonly log: InstallLog;
  readonly smokeTimeoutMs: number;
  readonly validateModelProviderSmoke?: (options: ModelProviderSmokeOptions) => Promise<void>;
}

export function createProviderAdapters(dependencies: ProviderAdapterDependencies): {
  readonly checkKey: CheckProviderKey;
  readonly listModels: ListModels;
  readonly validateModel: ValidateModel;
} {
  const { catalogTimeoutMs, fetch, log, smokeTimeoutMs } = dependencies;
  const loadCatalog = dependencies.fetchProviderCatalog ?? fetchProviderCatalog;
  const examineKey = dependencies.checkProviderKey ?? checkProviderKey;
  const runSmoke = dependencies.validateModelProviderSmoke ?? validateModelProviderSmoke;
  // The SDK prints its remarks to the terminal unless this global, its only switch, takes them.
  globalThis.AI_SDK_LOG_WARNINGS = ({ model, warnings }) => log.write("MODEL_SDK_WARNING", { model, warnings });

  const logSkipped = (provider: ModelProvider, entries: readonly SkippedCatalogEntry[]): void => {
    // Unreadable entries are named: a new field of the provider shows up here first.
    log.write("MODEL_CATALOG_ENTRIES_SKIPPED", {
      provider,
      unreadable: entries.filter(({ kind }) => kind === "unreadable").map(({ id }) => id),
      unsuitable: entries.filter(({ kind }) => kind === "unsuitable").length,
    });
  };

  return {
    checkKey: async (provider, apiKey) => {
      try {
        return await examineKey({ apiKey, fetch, providerId: provider, timeoutMs: catalogTimeoutMs });
      } catch (error) {
        throw explainProviderError(error, provider, {
          code: "OSINARA_INSTALL_MODEL_KEY_CHECK_FAILED",
          message: "Проверка ключа прервалась из-за непредвиденной ошибки",
        });
      }
    },
    listModels: async (provider, apiKey) => {
      try {
        return await loadCatalog({
          apiKey,
          fetch,
          onSkipped: (entries) => logSkipped(provider, entries),
          providerId: provider,
          timeoutMs: catalogTimeoutMs,
        });
      } catch (error) {
        throw explainProviderError(error, provider, {
          code: "OSINARA_INSTALL_MODEL_CATALOG_FAILED",
          message: "Загрузка списка моделей прервалась из-за непредвиденной ошибки",
        });
      }
    },
    validateModel: async (provider, apiKey, model, reasoning) => {
      try {
        // Voice is chosen after the model, so this config intentionally disables it.
        const config = buildModelProviderConfig(provider, model, reasoning, false);
        await runSmoke({
          apiKey,
          config,
          fetch,
          log: (record) => log.write("MODEL_CHECK_RECORD", record),
          timeoutMs: smokeTimeoutMs,
        });
      } catch (error) {
        throw explainProviderError(error, provider, {
          code: "OSINARA_INSTALL_MODEL_SMOKE_FAILED",
          message: "Проверка модели прервалась из-за непредвиденной ошибки",
        });
      }
    },
  };
}
