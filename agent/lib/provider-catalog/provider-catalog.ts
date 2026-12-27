/**
 * Live provider model catalog boundary.
 *
 * Exports:
 * - `fetchProviderCatalog`: models of one provider that can be installed, in the provider's order.
 * - `PROVIDER_CATALOG_ENDPOINTS`: list address of each provider and whether it needs a key.
 * - Public provider, protocol, model, reasoning, fetch, and options types.
 *
 * Key constructs:
 * - Provider-specific endpoint and auth contracts with an injected fetch dependency.
 * - models.dev (over 7 MB) is asked only for models their own provider does not describe.
 */
import { collectCatalogModels, entryLabel, readCatalogEntries, readEntryId } from "./catalog-entries.js";
import { parseDeepSeekModels } from "./deepseek-model-parser.js";
import { parseModelsDevModels } from "./models-dev-parser.js";
import { parseNeuralDeepModels } from "./neuraldeep-models.js";
import { parseOpenCodeGoModels } from "./opencode-go-model-parser.js";
import { parseOpenRouterModels } from "./openrouter-model-parser.js";
import { providerCatalogError } from "./provider-catalog-errors.js";
import type {
  CatalogEntryResult,
  FetchProviderCatalogOptions,
  ProviderCatalogModel,
  ProviderId,
  ProviderProtocol,
} from "./provider-catalog-types.js";
import { requestProviderJson } from "./provider-http.js";

export type {
  FetchProviderCatalogOptions,
  ModelPrice,
  ModelRestriction,
  ProviderCatalogFetch,
  ProviderCatalogModel,
  ProviderId,
  ProviderProtocol,
  ReasoningEffort,
  ReasoningSelection,
  SkippedCatalogEntry,
} from "./provider-catalog-types.js";

const MODELS_DEV_URL = "https://models.dev/api.json";

/** URLs and auth behavior are integration contracts, not environment-specific configuration. */
export const PROVIDER_CATALOG_ENDPOINTS = {
  deepseek: { authentication: "required", url: "https://api.deepseek.com/models" },
  minimax: { authentication: "required", url: "https://api.minimax.io/v1/models" },
  neuraldeep: { authentication: "required", url: "https://api.neuraldeep.ru/v1/models" },
  "opencode-go": { authentication: "optional", url: "https://opencode.ai/zen/go/v1/models" },
  // The order of the answer is the rank by tokens processed in the last week.
  openrouter: { authentication: "optional", url: "https://openrouter.ai/api/v1/models?sort=top-weekly" },
} as const satisfies Record<ProviderId, { authentication: "optional" | "required"; url: string }>;

async function describeWithModelsDev(
  options: FetchProviderCatalogOptions,
  liveIds: readonly string[],
  protocol: ProviderProtocol,
): Promise<CatalogEntryResult[]> {
  let directory: unknown;
  try {
    directory = await requestProviderJson({
      fetch: options.fetch,
      source: "models-dev",
      timeoutMs: options.timeoutMs,
      url: MODELS_DEV_URL,
    });
  } catch (error) {
    throw providerCatalogError("metadata-unavailable", options.providerId, { cause: error });
  }
  return parseModelsDevModels(directory, options.providerId, liveIds, protocol);
}

async function readMiniMaxModels(
  options: FetchProviderCatalogOptions,
  entries: readonly unknown[],
): Promise<CatalogEntryResult[]> {
  const liveIds = entries.flatMap((entry) => readEntryId(entry) ?? []);
  const unreadable = entries.flatMap((entry, index): CatalogEntryResult[] =>
    readEntryId(entry) === null ? [{ id: entryLabel(entry, index), kind: "unreadable" }] : []);
  if (liveIds.length === 0) return unreadable;
  return [...await describeWithModelsDev(options, liveIds, "anthropic-messages"), ...unreadable];
}

async function readDeepSeekModels(
  options: FetchProviderCatalogOptions,
  entries: readonly unknown[],
): Promise<CatalogEntryResult[]> {
  const parsed = parseDeepSeekModels(entries);
  const undescribed = parsed.flatMap((entry) => entry.kind === "undescribed" ? [entry.id] : []);
  let descriptions: readonly CatalogEntryResult[] = [];
  if (undescribed.length > 0) {
    try {
      descriptions = await describeWithModelsDev(options, undescribed, "openai-chat-completions");
    } catch (error) {
      // Models DeepSeek described itself do not need the directory; without any of them its failure is
      // the reason there is nothing to choose from.
      if (!parsed.some(({ kind }) => kind === "model")) throw error;
      descriptions = undescribed.map((id) => ({ id, kind: "unreadable" }));
    }
  }
  const described = new Map(undescribed.map((id, index) => [id, descriptions[index]!]));
  return parsed.map((entry) => entry.kind === "undescribed" ? described.get(entry.id)! : entry);
}

async function readEntries(
  options: FetchProviderCatalogOptions,
  entries: readonly unknown[],
): Promise<CatalogEntryResult[]> {
  switch (options.providerId) {
    case "deepseek": return await readDeepSeekModels(options, entries);
    case "minimax": return await readMiniMaxModels(options, entries);
    case "neuraldeep": return parseNeuralDeepModels(entries);
    case "opencode-go": return parseOpenCodeGoModels(entries);
    case "openrouter": return parseOpenRouterModels(entries);
  }
}

export async function fetchProviderCatalog(
  options: FetchProviderCatalogOptions,
): Promise<ProviderCatalogModel[]> {
  const { fetch, providerId, timeoutMs } = options;
  const endpoint = PROVIDER_CATALOG_ENDPOINTS[providerId];
  const apiKey = options.apiKey?.trim() ? options.apiKey : undefined;
  if (endpoint.authentication === "required" && apiKey === undefined) {
    throw providerCatalogError("auth-required", providerId);
  }
  const body = await requestProviderJson({ apiKey, fetch, source: providerId, timeoutMs, url: endpoint.url });
  const results = await readEntries(options, readCatalogEntries(providerId, body));
  return collectCatalogModels(providerId, results, options.onSkipped);
}
