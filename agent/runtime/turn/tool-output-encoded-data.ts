/**
 * Encoded data a tool result carries never reaches the model (#615).
 *
 * Exports:
 * - `ENCODED_DATA_MIN_CHARACTERS`: the shortest run of base64 that is omitted.
 * - `encodedDataNote`: what stands in place of an omitted run.
 * - `omitEncodedText`: one text without its encoded runs.
 * - `omitEncodedData`: a tool result without them: text, JSON strings at any depth, error text and
 *   the text parts of content. File and image parts stay: they are what a model looks at.
 *
 * A model cannot read base64, and a provider counts it at about one token per 1.2 characters, while
 * the history's estimate counts four bytes a token: on 20.12.2026 the base64url body of one Gmail
 * message (175 663 characters) left a chat unable to compact its history, and so to answer.
 *
 * What counts as encoded: a run of the base64 or base64url alphabet (with `\/`, as some JSON
 * encoders escape the slash) of at least `ENCODED_DATA_MIN_CHARACTERS` that mixes upper and lower
 * letters and digits and uses at least `ENCODED_DATA_MIN_DISTINCT_CHARACTERS` different characters —
 * a run of one letter, lowercase hex, identifiers and words chained by dashes do not — and
 * consecutive lines of the base64 alphabet of one width, as mail files and PEM wrap it, of that
 * length together. The last, shorter line of a wrapped run stays: it cannot be told from a word on
 * its own line. Base64 the rules miss (wrapped inside a JSON string, URL-encoded) still reaches the
 * history, where compaction copes with it.
 */
import type { JSONValue } from "@ai-sdk/provider";

import type { ToolResultOutput } from "./tool-calls.js";

export const ENCODED_DATA_MIN_CHARACTERS = 4_096;
/**
 * Base64 of a few kilobytes of anything but a run of one byte uses nearly all 64 of its symbols;
 * words chained by dashes or slashes use a few dozen at most.
 */
const ENCODED_DATA_MIN_DISTINCT_CHARACTERS = 50;
// Deeper JSON is left as it is: a tool result that deep holds no base64 worth the walk.
const JSON_DEPTH_LIMIT = 64;
// Mail wraps base64 at 76 characters and PEM at 64; a line under 40 is text as often as data.
const WRAPPED_LINE_MIN_CHARACTERS = 40;

// `\/` is an escaped slash only when its backslash is not itself escaped: `\\/` stays a backslash and a slash.
const RUN = /(?:[A-Za-z0-9+/_-]|(?<!\\)\\\/)+={0,2}/gu;
const WRAPPED_LINE = /^[A-Za-z0-9+/]+={0,2}$/u;

export function encodedDataNote(characters: number): string {
  return `[base64 data omitted: ${characters} characters; the source still holds it]`;
}

function mixesCharacterClasses(text: string): boolean {
  return /[A-Z]/u.test(text) && /[a-z]/u.test(text) && /\d/u.test(text);
}

function isEncoded(run: string): boolean {
  return run.length >= ENCODED_DATA_MIN_CHARACTERS && mixesCharacterClasses(run)
    && new Set(run).size >= ENCODED_DATA_MIN_DISTINCT_CHARACTERS;
}

/** Lines are split at `\n`; a CRLF line keeps its `\r`, which is not part of its width. */
function omitWrappedRuns(text: string): { omittedCharacters: number; text: string } {
  if (!text.includes("\n")) return { omittedCharacters: 0, text };
  const lines = text.split("\n");
  const width = (line: string) => {
    const content = line.endsWith("\r") ? line.slice(0, -1) : line;
    return content.length >= WRAPPED_LINE_MIN_CHARACTERS && WRAPPED_LINE.test(content) ? content.length : 0;
  };
  const kept: string[] = [];
  let omittedCharacters = 0;
  let index = 0;
  while (index < lines.length) {
    const lineWidth = width(lines[index]!);
    let end = index + 1;
    while (lineWidth > 0 && end < lines.length && width(lines[end]!) === lineWidth) end += 1;
    const block = lines.slice(index, end);
    // The `\r` closing the block's last line belongs to the line break after it.
    const carriageReturn = block.at(-1)!.endsWith("\r") ? "\r" : "";
    const joined = block.join("\n");
    const run = carriageReturn === "" ? joined : joined.slice(0, -1);
    if (block.length > 1 && isEncoded(run)) {
      kept.push(`${encodedDataNote(run.length)}${carriageReturn}`);
      omittedCharacters += run.length;
    } else {
      // One push per line: spreading a block of a hundred thousand lines overflows the call stack.
      for (const line of block) kept.push(line);
    }
    index = end;
  }
  return omittedCharacters === 0 ? { omittedCharacters, text } : { omittedCharacters, text: kept.join("\n") };
}

export function omitEncodedText(text: string): { omittedCharacters: number; text: string } {
  if (text.length < ENCODED_DATA_MIN_CHARACTERS) return { omittedCharacters: 0, text };
  const wrapped = omitWrappedRuns(text);
  let omittedCharacters = wrapped.omittedCharacters;
  const result = wrapped.text.replace(RUN, (run) => {
    if (!isEncoded(run)) return run;
    omittedCharacters += run.length;
    return encodedDataNote(run.length);
  });
  return omittedCharacters === 0 ? { omittedCharacters, text } : { omittedCharacters, text: result };
}

/** Keeps every value it does not change, so an output without encoded data stays the same object. */
function omitFromJson(value: JSONValue, counter: { omittedCharacters: number }, depth: number): JSONValue {
  if (depth > JSON_DEPTH_LIMIT) return value;
  if (typeof value === "string") {
    const result = omitEncodedText(value);
    counter.omittedCharacters += result.omittedCharacters;
    return result.text;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => omitFromJson(item, counter, depth + 1));
    return items.every((item, index) => item === value[index]) ? value : items;
  }
  if (value === null || typeof value !== "object") return value;
  let changed = false;
  const entries = Object.entries(value).map(([key, item]) => {
    const result = item === undefined ? item : omitFromJson(item, counter, depth + 1);
    changed ||= result !== item;
    return [key, result] as const;
  });
  return changed ? Object.fromEntries(entries) : value;
}

export function omitEncodedData(output: ToolResultOutput): { omittedCharacters: number; output: ToolResultOutput } {
  const counter = { omittedCharacters: 0 };
  const result = ((): ToolResultOutput => {
    switch (output.type) {
      case "text":
      case "error-text": {
        const value = omitEncodedText(output.value);
        counter.omittedCharacters += value.omittedCharacters;
        return value.text === output.value ? output : { ...output, value: value.text };
      }
      case "json":
      case "error-json": {
        const value = omitFromJson(output.value, counter, 0);
        return value === output.value ? output : { ...output, value };
      }
      case "content": {
        let changed = false;
        const value = output.value.map((part) => {
          if (part.type !== "text") return part;
          const text = omitEncodedText(part.text);
          counter.omittedCharacters += text.omittedCharacters;
          changed ||= text.text !== part.text;
          return text.text === part.text ? part : { ...part, text: text.text };
        });
        return changed ? { ...output, value } : output;
      }
      case "execution-denied":
        return output;
    }
  })();
  return { omittedCharacters: counter.omittedCharacters, output: result };
}
