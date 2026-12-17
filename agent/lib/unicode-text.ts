/**
 * Text limits counted in UTF-16 code units that never leave half a character behind.
 *
 * Exports:
 * - `cutToCodeUnits`: the longest prefix within a limit that does not split a surrogate pair.
 * - `replaceUnpairedSurrogates`: turns half a character into U+FFFD, as a UTF-8 encoder would.
 * - `hasUnpairedSurrogate`: whether a string holds half a character.
 *
 * A JavaScript string length counts UTF-16 code units, and a character outside the Basic
 * Multilingual Plane, most emoji among them, takes two. Half of such a pair is not text: a model
 * hub that encodes the request as UTF-8 refuses the whole call. On 17.12.2026 one such half in a
 * capped tool result silenced a group until its history was repaired (#612).
 */

const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
// `replace` with a global pattern always starts from the beginning; `test` uses the stateless one.
const EVERY_UNPAIRED_SURROGATE = new RegExp(UNPAIRED_SURROGATE.source, "g");

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** `text.slice(0, limit)`, one unit shorter when the limit falls inside a surrogate pair. */
export function cutToCodeUnits(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const end = limit > 0 && isHighSurrogate(text.charCodeAt(limit - 1)) ? limit - 1 : limit;
  return text.slice(0, end);
}

export function replaceUnpairedSurrogates(text: string): string {
  return text.replace(EVERY_UNPAIRED_SURROGATE, "�");
}

export function hasUnpairedSurrogate(text: string): boolean {
  return UNPAIRED_SURROGATE.test(text);
}
