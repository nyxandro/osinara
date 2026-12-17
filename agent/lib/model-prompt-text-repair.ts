/**
 * The last check before a prompt leaves for the model: no string in it may hold half a character.
 *
 * Exports:
 * - `repairPromptText`: the prompt with every unpaired surrogate replaced by U+FFFD, and how many
 *   strings changed.
 * - `promptTextRepairMiddleware`: applies it to every model call and logs
 *   `AGENT_MODEL_PROMPT_TEXT_REPAIRED` whenever it had to.
 *
 * Text is cut to limits in many places: tool output, search results, interjections, history
 * compaction. A cut inside a surrogate pair leaves half an emoji, and a hub that encodes the request
 * as UTF-8 answers 500 to every retry of the same history, so the chat goes silent for good (#612).
 * Cut sites keep pairs whole themselves; this check keeps one missed site from silencing a chat, and
 * its log line says a site still needs fixing.
 */
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";

import { hasUnpairedSurrogate, replaceUnpairedSurrogates } from "./unicode-text.js";

interface RepairCount {
  strings: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function repairString(value: string, count: RepairCount): string {
  if (!hasUnpairedSurrogate(value)) return value;
  count.strings += 1;
  return replaceUnpairedSurrogates(value);
}

/** Walks plain objects and arrays only: bytes, URLs and other instances pass through untouched. */
function repairValue(value: unknown, count: RepairCount): unknown {
  if (typeof value === "string") return repairString(value, count);
  if (Array.isArray(value)) {
    const items = value.map((item) => repairValue(item, count));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!isPlainObject(value)) return value;
  const entries = Object.entries(value).map(([key, item]) => [repairString(key, count), repairValue(item, count)] as const);
  const changed = entries.some(([key, item]) => !Object.hasOwn(value, key) || item !== value[key]);
  return changed ? Object.fromEntries(entries) : value;
}

/** An unchanged prompt comes back as the same object. */
export function repairPromptText(prompt: LanguageModelV4Prompt): { prompt: LanguageModelV4Prompt; repairedStrings: number } {
  const count: RepairCount = { strings: 0 };
  const repaired = repairValue(prompt, count) as LanguageModelV4Prompt;
  return { prompt: repaired, repairedStrings: count.strings };
}

export function promptTextRepairMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async transformParams({ model, params }) {
      const { prompt, repairedStrings } = repairPromptText(params.prompt);
      if (repairedStrings === 0) return params;
      console.warn(JSON.stringify({
        code: "AGENT_MODEL_PROMPT_TEXT_REPAIRED",
        modelId: model.modelId,
        provider: model.provider,
        repairedStrings,
      }));
      return { ...params, prompt };
    },
  };
}
