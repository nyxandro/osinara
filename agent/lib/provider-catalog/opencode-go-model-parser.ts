/**
 * OpenCode Go model catalog parser.
 *
 * Exports:
 * - `parseOpenCodeGoModels`: reads protocol, limits, tools and images from the live entries.
 *
 * Key constructs:
 * - The list itself says which protocol a model speaks, so new models appear without a release.
 * - Sources: https://opencode.ai/docs/console/api/models.md and a live list, both read 2026-12-24.
 */
import { z } from "zod";

import { MODEL_PROVIDER_MAX_OUTPUT_TOKENS } from "../model-provider-limits.js";
import { catalogTextSchema, entryLabel, textListSchema, tokenLimitSchema } from "./catalog-entries.js";
import type {
  CatalogEntryResult,
  ProviderCatalogModel,
  ProviderProtocol,
} from "./provider-catalog-types.js";
import { effortSelection, effortSelections } from "./reasoning-options.js";

/** Other names (`responses`, `generate-content`, `systemone`, …) are protocols we do not speak. */
const PROTOCOLS: Readonly<Record<string, ProviderProtocol>> = {
  "chat-completions": "openai-chat-completions",
  messages: "anthropic-messages",
};
/** "Free-tier chat models are only available from within OpenCode": anyone else gets HTTP 403. */
const OPENCODE_ONLY_SUFFIX = "-free";

const capabilitiesSchema = z.object({
  // While OpenCode's own source of descriptions is down, entries come with an id and nothing else.
  api: z.record(z.string(), z.unknown()),
  capabilities: z.object({
    reasoning: z.unknown().optional(),
    tools: z.object({ supported: z.boolean() }),
  }),
  modalities: z.object({ input: textListSchema, output: textListSchema }),
  recommended_api: z.string().optional().catch(undefined),
});
const identitySchema = z.object({
  id: catalogTextSchema,
  limit: z.object({
    context: tokenLimitSchema,
    input: tokenLimitSchema.optional(),
    output: tokenLimitSchema,
  }),
  name: catalogTextSchema,
});
const goSchema = z.object({
  go: z.object({
    featured: z.unknown().optional(),
    training: z.unknown().optional(),
  }).optional().catch(undefined),
});
const reasoningSchema = z.object({
  default: z.object({ type: z.unknown().optional(), value: z.unknown().optional() }).optional().catch(undefined),
  effort: z.array(z.unknown()).optional().catch(undefined),
  toggle: z.unknown().optional(),
});

function readProtocol(api: Record<string, unknown>, recommended: string | undefined): ProviderProtocol | null {
  const names = [...(recommended === undefined ? [] : [recommended]), ...Object.keys(api)];
  const name = names.find((candidate) => Object.hasOwn(api, candidate) && Object.hasOwn(PROTOCOLS, candidate));
  return name === undefined ? null : PROTOCOLS[name]!;
}

/**
 * Each transport can express one kind of control: Anthropic Messages switches thinking on and off, Chat
 * Completions sends an effort word. A switch without words says nothing about how to send it there.
 */
function readReasoning(
  value: unknown,
  protocol: ProviderProtocol,
): Pick<ProviderCatalogModel, "defaultReasoningOption" | "reasoningOptions"> {
  const parsed = reasoningSchema.safeParse(value);
  if (!parsed.success) return { defaultReasoningOption: null, reasoningOptions: [] };
  const { default: byDefault, effort, toggle } = parsed.data;
  if (protocol === "anthropic-messages") {
    return {
      defaultReasoningOption: null,
      reasoningOptions: toggle === true ? [{ type: "none" }, { mode: "adaptive", type: "enabled" }] : [],
    };
  }
  return {
    defaultReasoningOption: byDefault?.type === "effort" ? effortSelection(byDefault.value) : null,
    reasoningOptions: effortSelections(effort ?? []),
  };
}

export function parseOpenCodeGoModels(entries: readonly unknown[]): CatalogEntryResult[] {
  return entries.map((entry, index) => {
    const id = entryLabel(entry, index);
    const capabilities = capabilitiesSchema.safeParse(entry);
    if (!capabilities.success) return { id, kind: "unreadable" };
    const { api, capabilities: { reasoning, tools }, modalities, recommended_api } = capabilities.data;
    const protocol = readProtocol(api, recommended_api);
    if (
      protocol === null || !tools.supported || id.endsWith(OPENCODE_ONLY_SUFFIX)
      || !modalities.input.includes("text") || !modalities.output.includes("text")
    ) return { id, kind: "unsuitable" };

    const identity = identitySchema.safeParse(entry);
    if (!identity.success) return { id, kind: "unreadable" };
    const { limit, name } = identity.data;
    const go = goSchema.safeParse(entry).data?.go;
    return {
      kind: "model",
      model: {
        // `input` caps the prompt; the runtime compacts the history against this number, so it wins.
        contextWindowTokens: Math.min(limit.context, limit.input ?? limit.context),
        ...readReasoning(reasoning, protocol),
        displayName: name,
        id: identity.data.id,
        ...(go?.featured === true ? { isRecommended: true } : {}),
        maxOutputTokens: Math.min(limit.output, MODEL_PROVIDER_MAX_OUTPUT_TOKENS),
        protocol,
        ...(go?.training === true ? { restriction: "trains-on-requests" as const } : {}),
        // Modalities are MIME types here (`image/png`), unlike every other provider.
        supportsImageInput: modalities.input.some((type) => type === "image" || type.startsWith("image/")),
        supportsTools: true,
      },
    };
  });
}
