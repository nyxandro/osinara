/**
 * DeepSeek model catalog parser.
 *
 * Exports:
 * - `parseDeepSeekModels`: models described by DeepSeek's own list; the rest are returned as ids that
 *   need a description from models.dev.
 *
 * Key construct:
 * - The list publishes limits, images and efforts, and allows itself to omit any of them
 *   (https://api-docs.deepseek.com/api/list-models.md, read 2026-12-24). It never mentions tools: the
 *   pricing page documents them for every chat model, and the model check calls one before installing.
 */
import { z } from "zod";

import { MODEL_PROVIDER_MAX_OUTPUT_TOKENS } from "../model-provider-limits.js";
import { catalogTextSchema, entryLabel, readEntryId, textListSchema, tokenLimitSchema } from "./catalog-entries.js";
import type { CatalogEntryResult } from "./provider-catalog-types.js";
import { effortSelection, effortSelections } from "./reasoning-options.js";

const modelSchema = z.object({
  context_window: tokenLimitSchema,
  effort: z.object({
    default_level: z.unknown().optional(),
    supported_levels: z.array(z.unknown()),
  }).optional().catch(undefined),
  id: catalogTextSchema,
  input_modalities: textListSchema,
  max_output_tokens: tokenLimitSchema,
  name: catalogTextSchema,
  output_modalities: textListSchema,
});

export type DeepSeekEntryResult = CatalogEntryResult | { readonly id: string; readonly kind: "undescribed" };

export function parseDeepSeekModels(entries: readonly unknown[]): DeepSeekEntryResult[] {
  return entries.map((entry, index) => {
    const id = entryLabel(entry, index);
    const parsed = modelSchema.safeParse(entry);
    if (!parsed.success) {
      return readEntryId(entry) === null ? { id, kind: "unreadable" } : { id, kind: "undescribed" };
    }
    const model = parsed.data;
    if (!model.input_modalities.includes("text") || !model.output_modalities.includes("text")) {
      return { id, kind: "unsuitable" };
    }
    return {
      kind: "model",
      model: {
        contextWindowTokens: model.context_window,
        defaultReasoningOption: effortSelection(model.effort?.default_level),
        displayName: model.name,
        id: model.id,
        maxOutputTokens: Math.min(model.max_output_tokens, MODEL_PROVIDER_MAX_OUTPUT_TOKENS),
        protocol: "openai-chat-completions",
        // Turning thinking off is documented as always possible and is never among the levels.
        reasoningOptions: model.effort === undefined
          ? []
          : [{ type: "none" }, ...effortSelections(model.effort.supported_levels)],
        supportsImageInput: model.input_modalities.includes("image"),
        supportsTools: true,
      },
    };
  });
}
