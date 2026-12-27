/**
 * OpenRouter model catalog parser.
 *
 * Exports:
 * - `parseOpenRouterModels`: reads each entry on its own and marks the models worth showing first.
 *
 * Key constructs:
 * - Suitability (text, tools, chat completions, a known output limit) is decided before the limits are
 *   read, so an odd embedding model is not reported as a broken entry.
 * - Recommendations come from the weekly popularity order and the entry's own properties; no model is
 *   named here, so the list stays current without a release.
 */
import { z } from "zod";

import { MODEL_PROVIDER_MAX_OUTPUT_TOKENS } from "../model-provider-limits.js";
import { catalogTextSchema, entryLabel, textListSchema, tokenLimitSchema } from "./catalog-entries.js";
import type {
  CatalogEntryResult,
  ModelPrice,
  ProviderCatalogModel,
  ReasoningSelection,
} from "./provider-catalog-types.js";
import { effortSelection, effortSelections, REASONING_EFFORTS } from "./reasoning-options.js";

const CHAT_COMPLETIONS_ENDPOINT = "/api/v1/chat/completions";
const RECOMMENDED_MODELS = 8;
/** Long conversations with files are the assistant's normal day. */
const RECOMMENDED_CONTEXT_TOKENS = 128_000;
const TOKENS_IN_PRICE_UNIT = 1_000_000;
/** Request parameters that turn reasoning controls on; `include_reasoning` only shows the text. */
const REASONING_PARAMETERS = ["reasoning", "reasoning_effort"];

const capabilitiesSchema = z.object({
  architecture: z.object({
    input_modalities: textListSchema,
    output_modalities: textListSchema,
  }),
  // Entries served only by the Batch API carry other endpoints; older answers had no such field.
  endpoints: textListSchema.optional().catch(undefined),
  supported_parameters: textListSchema,
  top_provider: z.object({ max_completion_tokens: z.unknown().optional() }),
});
const identitySchema = z.object({
  context_length: tokenLimitSchema,
  id: catalogTextSchema,
  name: catalogTextSchema,
  top_provider: z.object({
    context_length: tokenLimitSchema.nullish(),
    max_completion_tokens: tokenLimitSchema,
  }),
});
const extrasSchema = z.object({
  expiration_date: z.unknown().optional(),
  pricing: z.object({ completion: z.string(), prompt: z.string() }).optional().catch(undefined),
  reasoning: z.unknown().optional(),
});
const reasoningSchema = z.object({
  default_effort: z.unknown().optional(),
  default_enabled: z.unknown().optional(),
  mandatory: z.boolean(),
  // Null means "every effort"; an absent field tells nothing, so no choice is offered.
  supported_efforts: z.array(z.unknown()).nullable(),
});

type Reasoning = Pick<ProviderCatalogModel, "defaultReasoningOption" | "reasoningOptions">;

const NO_REASONING_CONTROL: Reasoning = { defaultReasoningOption: null, reasoningOptions: [] };

function readReasoning(value: unknown, parameters: readonly string[]): Reasoning {
  if (!parameters.some((parameter) => REASONING_PARAMETERS.includes(parameter))) return NO_REASONING_CONTROL;
  const parsed = reasoningSchema.safeParse(value);
  if (!parsed.success) return NO_REASONING_CONTROL;

  const { default_effort, default_enabled, mandatory, supported_efforts } = parsed.data;
  const none: ReasoningSelection = { type: "none" };
  const supported = effortSelections(supported_efforts ?? REASONING_EFFORTS);
  return {
    defaultReasoningOption: effortSelection(default_effort)
      ?? (default_enabled === false && !mandatory ? none : null),
    reasoningOptions: mandatory ? supported.filter(({ type }) => type !== "none") : [none, ...supported],
  };
}

/** Prices are dollars per token as text; routers that pick a model themselves publish `-1`. */
function readPrice(pricing: { completion: string; prompt: string } | undefined): ModelPrice | undefined {
  if (pricing === undefined || pricing.prompt.trim() === "" || pricing.completion.trim() === "") return undefined;
  const input = Number(pricing.prompt) * TOKENS_IN_PRICE_UNIT;
  const output = Number(pricing.completion) * TOKENS_IN_PRICE_UNIT;
  return Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0
    ? { input, output }
    : undefined;
}

function readExpiry(value: unknown): string | undefined {
  return typeof value === "string" ? /^\d{4}-\d{2}-\d{2}/u.exec(value)?.[0] : undefined;
}

interface ParsedEntry {
  readonly result: CatalogEntryResult;
  readonly worthRecommending: boolean;
}

function parseEntry(entry: unknown, index: number): ParsedEntry {
  const skipped = (kind: "unreadable" | "unsuitable"): ParsedEntry => ({
    result: { id: entryLabel(entry, index), kind },
    worthRecommending: false,
  });
  const capabilities = capabilitiesSchema.safeParse(entry);
  if (!capabilities.success) return skipped("unreadable");
  const { architecture, endpoints, supported_parameters: parameters, top_provider } = capabilities.data;
  const suitable = architecture.input_modalities.includes("text")
    && architecture.output_modalities.includes("text")
    && parameters.includes("tools")
    && (endpoints === undefined || endpoints.includes(CHAT_COMPLETIONS_ENDPOINT))
    // Without a published output limit there is nothing truthful to put into the configuration.
    && top_provider.max_completion_tokens !== null && top_provider.max_completion_tokens !== undefined;
  if (!suitable) return skipped("unsuitable");

  const identity = identitySchema.safeParse(entry);
  const extras = extrasSchema.safeParse(entry);
  if (!identity.success || !extras.success) return skipped("unreadable");
  const { context_length: context, id, name, top_provider: limits } = identity.data;
  const price = readPrice(extras.data.pricing);
  const expiresOn = readExpiry(extras.data.expiration_date);
  const contextWindowTokens = Math.min(context, limits.context_length ?? context);
  const supportsImageInput = architecture.input_modalities.includes("image");
  return {
    result: {
      kind: "model",
      model: {
        contextWindowTokens,
        ...readReasoning(extras.data.reasoning, parameters),
        displayName: name,
        ...(expiresOn === undefined ? {} : { expiresOn }),
        id,
        maxOutputTokens: Math.min(limits.max_completion_tokens, MODEL_PROVIDER_MAX_OUTPUT_TOKENS),
        ...(price === undefined ? {} : { priceUsdPerMillionTokens: price }),
        protocol: "openai-chat-completions",
        ...(id.endsWith(":free") ? { restriction: "free-daily-limit" as const } : {}),
        supportsImageInput,
        supportsTools: true,
      },
    },
    worthRecommending: supportsImageInput
      && architecture.output_modalities.length === 1
      && contextWindowTokens >= RECOMMENDED_CONTEXT_TOKENS
      && (extras.data.expiration_date ?? null) === null
      // Variants (`:free`, `:tee`), moving aliases (`~`) and OpenRouter's own routers are for those who
      // look for them.
      && !id.includes(":") && !id.startsWith("~") && !id.startsWith("openrouter/"),
  };
}

export function parseOpenRouterModels(entries: readonly unknown[]): CatalogEntryResult[] {
  const recommendedAuthors = new Set<string>();
  return entries.map((entry, index) => {
    const { result, worthRecommending } = parseEntry(entry, index);
    if (result.kind !== "model" || !worthRecommending) return result;
    // One model per author: the weekly top is otherwise several versions of the same one.
    const author = result.model.id.split("/")[0]!;
    if (recommendedAuthors.size >= RECOMMENDED_MODELS || recommendedAuthors.has(author)) return result;
    recommendedAuthors.add(author);
    return { kind: "model", model: { ...result.model, isRecommended: true } };
  });
}
