/**
 * Model descriptions from models.dev for providers whose own list has only names.
 *
 * Exports:
 * - `parseModelsDevModels`: describes the given live ids, each on its own.
 *
 * Key constructs:
 * - Only ids from the live list are read: a malformed description of a model nobody offers is not our
 *   business.
 * - Reasoning options are translated only when the selected transport can express them; an unknown kind
 *   of option is dropped, the model stays.
 */
import { z } from "zod";

import { MODEL_PROVIDER_MAX_OUTPUT_TOKENS } from "../model-provider-limits.js";
import { catalogTextSchema, textListSchema, tokenLimitSchema } from "./catalog-entries.js";
import { providerCatalogError } from "./provider-catalog-errors.js";
import type {
  CatalogEntryResult,
  ProviderId,
  ProviderProtocol,
  ReasoningSelection,
} from "./provider-catalog-types.js";
import { effortSelections } from "./reasoning-options.js";

const capabilitiesSchema = z.object({
  modalities: z.object({ input: textListSchema, output: textListSchema }),
  tool_call: z.boolean(),
});
const modelSchema = z.object({
  limit: z.object({ context: tokenLimitSchema, output: tokenLimitSchema }),
  name: catalogTextSchema,
  reasoning_options: z.array(z.unknown()).optional().catch(undefined),
});
const toggleSchema = z.object({ type: z.literal("toggle") });
const effortSchema = z.object({ type: z.literal("effort"), values: z.array(z.unknown()) });

function readReasoningOption(option: unknown, protocol: ProviderProtocol): ReasoningSelection[] {
  if (toggleSchema.safeParse(option).success) {
    // OpenAI transports can switch thinking off; switching it on takes an effort word.
    return protocol === "anthropic-messages"
      ? [{ type: "none" }, { mode: "adaptive", type: "enabled" }]
      : [{ type: "none" }];
  }
  const effort = effortSchema.safeParse(option);
  return effort.success && protocol === "openai-chat-completions" ? effortSelections(effort.data.values) : [];
}

function parseModel(id: string, description: unknown, protocol: ProviderProtocol): CatalogEntryResult {
  const capabilities = capabilitiesSchema.safeParse(description);
  if (!capabilities.success) return { id, kind: "unreadable" };
  const { modalities, tool_call: supportsTools } = capabilities.data;
  if (!supportsTools || !modalities.input.includes("text") || !modalities.output.includes("text")) {
    return { id, kind: "unsuitable" };
  }
  const parsed = modelSchema.safeParse(description);
  if (!parsed.success) return { id, kind: "unreadable" };
  const { limit, name, reasoning_options: reasoningOptions } = parsed.data;
  return {
    kind: "model",
    model: {
      contextWindowTokens: limit.context,
      defaultReasoningOption: null,
      displayName: name,
      id,
      maxOutputTokens: Math.min(limit.output, MODEL_PROVIDER_MAX_OUTPUT_TOKENS),
      protocol,
      reasoningOptions: (reasoningOptions ?? []).flatMap((option) => readReasoningOption(option, protocol)),
      supportsImageInput: modalities.input.includes("image"),
      supportsTools: true,
    },
  };
}

export function parseModelsDevModels(
  body: unknown,
  providerId: ProviderId,
  liveIds: readonly string[],
  protocol: ProviderProtocol,
): CatalogEntryResult[] {
  const directory = z.object({
    [providerId]: z.object({ models: z.record(z.string(), z.unknown()) }),
  }).safeParse(body);
  const models = directory.data?.[providerId]?.models;
  if (models === undefined) throw providerCatalogError("metadata-response-invalid", providerId);
  // A live model models.dev has not described yet has unknown abilities, so it cannot be offered.
  return liveIds.map((id) => Object.hasOwn(models, id)
    ? parseModel(id, models[id], protocol)
    : { id, kind: "unsuitable" });
}
