/**
 * The last check before a prompt leaves for the model: no string in it may hold half a character.
 *
 * Exports:
 * - `repairPromptText`: the prompt with every unpaired surrogate replaced by U+FFFD, how many
 *   strings changed, and where the first of them were.
 * - `promptTextRepairMiddleware`: applies it to every model call and logs
 *   `AGENT_MODEL_PROMPT_TEXT_REPAIRED` whenever it had to.
 *
 * Text is cut to limits in many places: tool output, search results, interjections, history
 * compaction. A cut inside a surrogate pair leaves half an emoji, and a hub that encodes the request
 * as UTF-8 answers 500 to every retry of the same history, so the chat goes silent for good (#612).
 * Cut sites keep pairs whole themselves; this check keeps one missed site from silencing a chat, and
 * its log line points at the part of the prompt that site produced. Such a half may already be
 * stored in history (`json` columns accept it), so the line repeats on each call of that chat until
 * compaction drops the message.
 */
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";

import { isPlainObject } from "../runtime/json.js";
import { hasUnpairedSurrogate, replaceUnpairedSurrogates } from "./unicode-text.js";

/** Enough to find the cut site; a prompt with many halves usually has one source. */
const LOGGED_REPAIR_PATHS = 3;

interface RepairLog {
  readonly paths: string[];
  strings: number;
}

function repairString(value: string, path: string, log: RepairLog): string {
  if (!hasUnpairedSurrogate(value)) return value;
  log.strings += 1;
  if (log.paths.length < LOGGED_REPAIR_PATHS) log.paths.push(path);
  return replaceUnpairedSurrogates(value);
}

/** Walks plain objects and arrays only: bytes, URLs and other instances pass through untouched. */
function repairValue(value: unknown, path: string, log: RepairLog): unknown {
  if (typeof value === "string") return repairString(value, path, log);
  if (Array.isArray(value)) {
    const items = value.map((item, index) => repairValue(item, `${path}[${index}]`, log));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (value === null || typeof value !== "object" || !isPlainObject(value)) return value;
  const entries = Object.entries(value).map(([key, item]) => {
    const itemPath = `${path}.${key}`;
    return [repairString(key, itemPath, log), repairValue(item, itemPath, log)] as const;
  });
  const changed = entries.some(([key, item]) => !Object.hasOwn(value, key) || item !== value[key]);
  return changed ? Object.fromEntries(entries) : value;
}

/** An unchanged prompt comes back as the same object. Paths read like `[12].content[0].output.value`. */
export function repairPromptText(prompt: LanguageModelV4Prompt): {
  prompt: LanguageModelV4Prompt;
  repairedPaths: readonly string[];
  repairedStrings: number;
} {
  const log: RepairLog = { paths: [], strings: 0 };
  const repaired = repairValue(prompt, "", log) as LanguageModelV4Prompt;
  return { prompt: repaired, repairedPaths: log.paths, repairedStrings: log.strings };
}

/** The message role and, inside a tool call or result, the tool name of a repaired path. */
function describeRepair(prompt: LanguageModelV4Prompt, path: string) {
  const match = /^\[(\d+)\](?:\.content\[(\d+)\])?/.exec(path);
  const message = match === null ? undefined : prompt[Number(match[1])];
  const content: unknown = message?.content;
  const part: unknown = match?.[2] !== undefined && Array.isArray(content) ? content[Number(match[2])] : undefined;
  const toolName = part !== null && typeof part === "object" && "toolName" in part && typeof part.toolName === "string"
    ? part.toolName
    : undefined;
  return { path, ...(message === undefined ? {} : { role: message.role }), ...(toolName === undefined ? {} : { toolName }) };
}

export function promptTextRepairMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async transformParams({ model, params }) {
      const { prompt, repairedPaths, repairedStrings } = repairPromptText(params.prompt);
      if (repairedStrings === 0) return params;
      console.warn(JSON.stringify({
        code: "AGENT_MODEL_PROMPT_TEXT_REPAIRED",
        modelId: model.modelId,
        provider: model.provider,
        repairedStrings,
        repaired: repairedPaths.map((path) => describeRepair(params.prompt, path)),
      }));
      return { ...params, prompt };
    },
  };
}
