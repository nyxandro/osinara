/**
 * What the agent is told about foreign letters in the text it wrote.
 *
 * Exports:
 * - `foreignLettersAnswerNotice`: about an answer that has not gone out yet; the runtime returns the answer to the
 *   model with it (`checkTelegramAnswer`).
 * - `foreignLettersToolNotice`: about the input of a tool call that has run, added to its result.
 *
 * Key constructs:
 * - The agent decides: a place may be a slip or a quotation. Nothing here forbids a text or changes it. The answer's
 *   wording was measured on 2026-12-22 against real broken answers and invented meant ones: asked only for the places,
 *   the model lost meaning («памятьagent» became «память аг»); writing the whole answer again it repaired them, and
 *   naming what makes a word meant kept the quotations.
 * - The model writes the whole answer again and may miss a slip or make a new one: on 2026-12-23 a corrected answer went
 *   out with «не糊ню». So a corrected answer is looked at once more, only for letters inside a Russian word: a foreign
 *   word by itself is what the model has just decided to keep. Stricter wording did not help on the stand.
 * - A slip in a file, a record or a letter outlives the turn and may reach people outside the chat, so every tool is
 *   checked by its input, without a list of tools to keep.
 * - A letter that has gone out is named apart: told only to fix what it wrote, the agent sent such a letter again in 3
 *   runs of 3 on the same stand.
 * - The log holds counts only: the text may be personal, and logs leave this server.
 */
import { markdownTextRanges, readMarkdownTree } from "../markdown-syntax.js";
import { cutToCodeUnits, replaceUnpairedSurrogates } from "../unicode-text.js";
import { findForeignLetters, isInsideRussianWord, type ForeignLettersPlace } from "./foreign-letters.js";

const SHOWN_PLACES_LIMIT = 20;
const SHOWN_FRAGMENT_CHARACTERS = 60;
const EXCERPT_CONTEXT_CHARACTERS = 30;

interface FoundPlace {
  readonly place: ForeignLettersPlace;
  readonly text: string;
}

/** Text copied from a page stands here: it must not close the block it is shown in. */
function shown(text: string): string {
  return replaceUnpairedSurrogates(text).replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** The place with a little of its own line on both sides; a long one is cut, since the notice stays in the history. */
function described({ place, text }: FoundPlace): string {
  const before = text.slice(Math.max(0, place.start - EXCERPT_CONTEXT_CHARACTERS), place.start).split("\n").at(-1)!;
  const after = text.slice(place.end, place.end + EXCERPT_CONTEXT_CHARACTERS).split("\n")[0]!;
  const cut = cutToCodeUnits(place.fragment, SHOWN_FRAGMENT_CHARACTERS);
  const fragment = cut.length < place.fragment.length ? `${cut}…` : cut;
  return `[${shown(fragment)}] in «${shown(`${before}${fragment}${after}`.trim())}»`;
}

function listed(places: readonly FoundPlace[]): string {
  const lines = places.slice(0, SHOWN_PLACES_LIMIT).map((found, index) => `${index + 1}. ${described(found)}`);
  const rest = places.length - lines.length;
  return [...lines, ...(rest > 0 ? [`and ${rest} more like these.`] : [])].join("\n");
}

function logFound(places: readonly FoundPlace[], where: Readonly<Record<string, number | string>>): void {
  const foreign = places.filter(({ place }) => place.kind === "foreign").length;
  console.info(JSON.stringify({ code: "AGENT_FOREIGN_LETTERS_FOUND", foreign, mixed: places.length - foreign, ...where }));
}

export function foreignLettersAnswerNotice(text: string, turnId: string, timesReturned = 0): string | undefined {
  const all = findForeignLetters(text);
  const found = timesReturned === 0 ? all : all.filter(isInsideRussianWord);
  if (found.length === 0) return undefined;
  // Code, addresses and tags are not Russian text, and a change there would break them.
  const readable = markdownTextRanges(text, readMarkdownTree(text));
  const places = found
    .filter((place) => readable.some((range) => range.start <= place.start && place.end <= range.end))
    .map((place) => ({ place, text }));
  if (places.length === 0) return undefined;
  logFound(places, { surface: "answer", timesReturned, turnId });
  return [
    "Your answer has not gone out yet: letters of another writing system stand inside its Russian text.",
    listed(places),
    "Decide about each place. It is meant when it stands beside its Russian meaning or reading (in brackets, in quotation marks, after a dash), when the reader asked for it, or when it is a foreign abbreviation with a Russian ending: keep it letter for letter, the reader needs the original. It is a slip when a Russian word is simply missing there: write that word, in the form the sentence needs. Then write the whole answer again, word for word the same everywhere else, with its formatting, links and buttons. Do not mention this notice.",
  ].join("\n");
}

function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsOf) : [];
}

export function foreignLettersToolNotice(call: {
  readonly callId: string;
  /** The call ended with an error the model reads. */
  readonly failed: boolean;
  readonly input: unknown;
  readonly toolName: string;
}): string | undefined {
  const places = textsOf(call.input).flatMap((text) => findForeignLetters(text).map((place) => ({ place, text })));
  if (places.length === 0) return undefined;
  logFound(places, { callId: call.callId, surface: "tool", toolName: call.toolName });
  return [
    "<text_check>",
    "Letters of another writing system stand inside the Russian text you wrote in this call:",
    listed(places),
    ...(call.failed ? [
      "The call ended with an error. If you make it again, put the right Russian words there first, unless a place is meant as it is.",
    ] : [
      "Decide about each place:",
      "- meant as it is (a quotation, a translation, a name, a search, a replacement of this very text): leave it;",
      "- a slip in what you can still change (a file, the memory, a reminder, a card, a draft): put the right Russian words there before you go on;",
      "- a slip in what this call has already sent to people (a letter, a message): never send it a second time on your own; tell the person which word went out wrong and offer a correction.",
    ]),
    "Do not mention this check.",
    "</text_check>",
  ].join("\n");
}
