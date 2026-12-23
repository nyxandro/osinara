/**
 * Finds letters of another writing system inside Russian text: the slips of the model that wrote it.
 *
 * Exports:
 * - `ForeignLettersPlace`: one place, as the whole word (or run of words) that has to be looked at.
 * - `findForeignLetters`: the places of a text in order.
 * - `isInsideRussianWord`: whether a place mixes writing systems within a word. That is nearly always a slip (a name with
 *   a Russian ending, «Dockerом», looks the same), while a foreign word by itself may well be meant.
 *
 * Key constructs:
 * - Models of the Qwen family mix languages: a Chinese word or a Latin syllable turns up in the middle of a Russian
 *   phrase («про距离», «restaurанный»). Whether it is a slip or meant (a quotation, a name) only its author can tell, so
 *   this module points at places and changes nothing.
 * - Only a line that holds Cyrillic is Russian text. A line written wholly in another language is never a place.
 * - `foreign`: a letter that is not Latin, Cyrillic or Greek. The place is the whole word around it, glued Cyrillic
 *   included, because that word has to be replaced as a whole; neighbours apart only by spaces and marks are one place.
 * - `mixed`: Cyrillic and Latin within one word of three letters or more. Letters that look the same in both alphabets
 *   do not count: a person reads the right word. A foreign word standing by itself is not told from a name.
 * - What only looks like a mixed word in a command stays out: an escape (`\n`, `\u00ab`), a colour code (`[31m`), a
 *   format (`%d`) and the end of a range (`a-z`) are not part of the word after them. So does a foreign abbreviation
 *   with a Russian ending («PDFка»), which is written that way on purpose.
 */
export interface ForeignLettersPlace {
  /** Offset right after the fragment. */
  readonly end: number;
  readonly fragment: string;
  readonly kind: "foreign" | "mixed";
  readonly start: number;
}

const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const LETTER = /\p{L}/gu;
const CYRILLIC = /\p{Script=Cyrillic}/u;
const FOREIGN_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Common}\p{Script=Inherited}]/u;
// Latin letters drawn like Cyrillic ones are left out.
const DISTINCT_LATIN = /(?![aceopxyABCEHKMOPTX])\p{Script=Latin}/u;
const MIXED_WORD_MIN_LETTERS = 3;
const ABBREVIATION_WITH_ENDING = /^[A-Z]{2,}[а-яё]{1,5}$/u;
// Neighbours merge over spaces and ordinary marks; formatting and brackets keep them apart.
const APART = /[\p{L}\p{N}*_|~[\]()<>`]/u;
/** What precedes a word in a command, and how much of the word belongs to it. */
const TECHNICAL_STARTS: ReadonlyArray<{ readonly before: RegExp; readonly start: RegExp }> = [
  { before: /\\$/u, start: /^(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|[A-Za-z])/u },
  { before: /\[(?:\d+;)*$/u, start: /^\d+m/u },
  { before: /%[-+ #.]*$/u, start: /^\d*[A-Za-z]/u },
  { before: /[aA]-$/u, start: /^[zZ]/u },
];
const TECHNICAL_LOOKBEHIND = 12;

function placeKind(word: string): ForeignLettersPlace["kind"] | null {
  if (FOREIGN_LETTER.test(word)) return "foreign";
  if (!CYRILLIC.test(word) || (word.match(LETTER)?.length ?? 0) < MIXED_WORD_MIN_LETTERS) return null;
  if (ABBREVIATION_WITH_ENDING.test(word)) return null;
  // An accented letter is compared by its base: «Карéн» holds a look-alike «e» and an accent.
  return DISTINCT_LATIN.test(word.normalize("NFD")) ? "mixed" : null;
}

export function isInsideRussianWord(place: ForeignLettersPlace): boolean {
  return place.kind === "mixed" || CYRILLIC.test(place.fragment);
}

function technicalStart(line: string, index: number, word: string): number {
  const before = line.slice(Math.max(0, index - TECHNICAL_LOOKBEHIND), index);
  for (const rule of TECHNICAL_STARTS) {
    const start = rule.before.test(before) ? rule.start.exec(word) : null;
    if (start !== null) return start[0].length;
  }
  return 0;
}

export function findForeignLetters(text: string): ForeignLettersPlace[] {
  const places: Array<{ end: number; readonly kind: ForeignLettersPlace["kind"]; readonly start: number }> = [];
  let lineStart = 0;
  for (const line of text.split("\n")) {
    if (CYRILLIC.test(line)) {
      for (const match of line.matchAll(WORD)) {
        const skipped = technicalStart(line, match.index, match[0]);
        const word = match[0].slice(skipped);
        const kind = placeKind(word);
        if (kind === null) continue;
        const start = lineStart + match.index + skipped;
        const previous = places.at(-1);
        if (kind === "foreign" && previous?.kind === "foreign" && previous.start >= lineStart && !APART.test(text.slice(previous.end, start))) {
          previous.end = start + word.length;
        } else {
          places.push({ end: start + word.length, kind, start });
        }
      }
    }
    lineStart += line.length + 1;
  }
  return places.map((place) => ({ ...place, fragment: text.slice(place.start, place.end) }));
}
