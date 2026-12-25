/**
 * NeuralDeep models the agent is known to work with.
 *
 * Exports:
 * - `parseNeuralDeepModels`: documented models present in the live list of this key.
 *
 * Key constructs:
 * - The list names its tool and image fields nowhere in the documentation, so a model outside the table
 *   below has unknown abilities and is not offered.
 * - The context window comes from the live list: it is already lowered to the key's plan
 *   (https://neuraldeep.ru/docs/limits.md, read 2026-12-24).
 */
import { z } from "zod";

import { entryLabel, readEntryId, tokenLimitSchema } from "./catalog-entries.js";
import type { CatalogEntryResult } from "./provider-catalog-types.js";

/** "256k ctx" of https://neuraldeep.ru/llms.txt for both models. */
const DOCUMENTED_CONTEXT_TOKENS = 262_144;
/** NeuralDeep publishes no output limit; this cap is ours. */
const REQUEST_OUTPUT_TOKENS = 16_384;

/** Documented there as `chat · tools · reasoning · vision (image)`. */
const DOCUMENTED_MODELS: Readonly<Record<string, string>> = {
  "qwen3.8-27b": "Qwen 3.8 27B",
  "qwen3.8-flash-next-ru": "Qwen 3.8 Flash Next",
};

const planLimitSchema = z.object({ limit: z.object({ context: tokenLimitSchema }) });

export function parseNeuralDeepModels(entries: readonly unknown[]): CatalogEntryResult[] {
  return entries.map((entry, index) => {
    const id = readEntryId(entry);
    if (id === null) return { id: entryLabel(entry, index), kind: "unreadable" };
    if (!Object.hasOwn(DOCUMENTED_MODELS, id)) return { id, kind: "unsuitable" };
    return {
      kind: "model",
      model: {
        contextWindowTokens: planLimitSchema.safeParse(entry).data?.limit.context ?? DOCUMENTED_CONTEXT_TOKENS,
        defaultReasoningOption: null,
        displayName: DOCUMENTED_MODELS[id]!,
        id,
        maxOutputTokens: REQUEST_OUTPUT_TOKENS,
        protocol: "openai-chat-completions",
        reasoningOptions: [],
        supportsImageInput: true,
        supportsTools: true,
      },
    };
  });
}
