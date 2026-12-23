/**
 * The reaction block of a model's answer: `<telegram-reaction>👍</telegram-reaction>`.
 *
 * Exports:
 * - `TELEGRAM_REACTION_TAG`: the tag's name, by which a text that may hold a block is recognized.
 * - `TelegramReactionReading`: the answer without the block, the emoji, and whether a block was there.
 * - `readTelegramReactionDirective`: reads and removes every block.
 *
 * Key construct:
 * - The block is transport syntax: any occurrence outside code is removed and never reaches a person,
 *   while the text around it is an answer like any other. Code keeps its literal content, so an answer
 *   may explain how reactions work.
 */
import { markdownCodeRanges, readMarkdownTree } from "./markdown-syntax.js";
import { isTelegramMessageReactionEmoji, type TelegramMessageReactionEmoji } from "./telegram-message-reaction.js";

export const TELEGRAM_REACTION_TAG = "telegram-reaction";

const OPEN_TAG = `<${TELEGRAM_REACTION_TAG}(?:\\s[^<>]*)?(?<!/)>`;
const CLOSE_TAG = `</${TELEGRAM_REACTION_TAG}>`;
// The longest emoji Telegram takes as a reaction is a few joined symbols; more than this is a sentence.
const UNCLOSED_EMOJI_MAX_LENGTH = 16;
const DIRECTIVE_PATTERN = new RegExp([
  // A block that ends its line takes the blank lines before it along, so no gap stays where it stood.
  // The closing tag may be missing there: what follows the opening one is then the emoji alone.
  `(?:\\n[ \\t]*){0,3}${OPEN_TAG}(?:(?<lineEmoji>[^<]*)${CLOSE_TAG}|[ \\t]*(?<unclosed>[^<\\s]{1,${UNCLOSED_EMOJI_MAX_LENGTH}}))[ \\t]*(?=\\n|$)`,
  `${OPEN_TAG}(?<emoji>[^<]*)${CLOSE_TAG}`,
  `</?${TELEGRAM_REACTION_TAG}(?:\\s[^<>]*)?/?>`,
].join("|"), "gu");

export interface TelegramReactionReading {
  /** The first usable reaction; null when there is none. */
  readonly emoji: TelegramMessageReactionEmoji | null;
  /** Whether the answer held a block or a stray tag of one, usable or not. */
  readonly found: boolean;
  readonly markdown: string;
}

export function readTelegramReactionDirective(markdown: string): TelegramReactionReading {
  if (!markdown.includes(TELEGRAM_REACTION_TAG)) return { emoji: null, found: false, markdown };
  const code = markdownCodeRanges(readMarkdownTree(markdown));
  let emoji: TelegramMessageReactionEmoji | null = null;
  let found = false;
  const text = markdown.replace(DIRECTIVE_PATTERN, (...args: unknown[]) => {
    const whole = args[0] as string;
    const groups = args.at(-1) as { emoji?: string; lineEmoji?: string; unclosed?: string };
    const tagStart = (args.at(-3) as number) + whole.indexOf("<");
    if (code.some((range) => tagStart >= range.start && tagStart < range.end)) return whole;
    found = true;
    const value = (groups.lineEmoji ?? groups.unclosed ?? groups.emoji ?? "").trim();
    if (emoji === null && isTelegramMessageReactionEmoji(value)) emoji = value;
    return "";
  });
  return found ? { emoji, found, markdown: text.trim() } : { emoji: null, found, markdown };
}
