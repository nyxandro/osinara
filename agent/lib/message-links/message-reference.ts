/**
 * Links to messages of the current chat, written by the model as `[words](#4415)` (#640).
 *
 * Exports:
 * - `MESSAGE_NUMBER_PATTERN`: the number of a timeline record, as the model sees it after `#`.
 * - `messageReferenceNumbers`: the numbers an answer links to.
 * - `withMessageAddresses`: the answer with addresses in place of the numbers.
 * - `withoutMessageAddresses`: a sent text with only the words of such links, for text the model reads back.
 * - `telegramMessageAddress`: where a message of a supergroup opens for its members.
 * - `isTelegramMessageAddress`: whether a link is exactly such an address.
 *
 * Key constructs:
 * - The model knows only record numbers; Telegram's own numbers are looked up by the server for the
 *   records of this very chat, so a link never leads into another one.
 * - The address names the group by its id, not by its public name (owner's decision, 26.12.2026): it
 *   opens for members only and outlives a rename. An ordinary group and a private chat have none.
 * - A reference without an address leaves its words: the answer loses a link, never a sentence.
 */
import { markdownCodeRanges, readMarkdownTree } from "../markdown-syntax.js";

/** A timeline number is a PostgreSQL bigint; 18 digits always fit. */
export const MESSAGE_NUMBER_PATTERN = /^[1-9]\d{0,17}$/u;

// The words may hold one level of brackets, as Markdown allows; an image mark is not a link.
const REFERENCE_PATTERN = /(?<![!\\])\[((?:[^[\]]|\[[^[\]]*\])+)\]\(#([1-9]\d{0,17})\)/gu;
const ADDRESSED_REFERENCE_PATTERN = /\[((?:[^[\]]|\[[^[\]]*\])+)\]\(https:\/\/t\.me\/c\/[1-9]\d*\/[1-9]\d*\)/gu;
const MESSAGE_ADDRESS_PATTERN = /^https:\/\/t\.me\/c\/[1-9]\d*\/[1-9]\d*$/u;
// Bot API writes a supergroup as minus this number minus the id its links use.
const SUPERGROUP_ID_OFFSET = 1_000_000_000_000n;
const GROUP_CHAT_ID_PATTERN = /^-[1-9]\d*$/u;

function replaceReferences(markdown: string, replace: (words: string, number: string, reference: string) => string): string {
  if (!markdown.includes("](#")) return markdown;
  const code = markdownCodeRanges(readMarkdownTree(markdown));
  return markdown.replace(REFERENCE_PATTERN, (reference: string, words: string, number: string, index: number) =>
    code.some((range) => index >= range.start && index < range.end) ? reference : replace(words, number, reference));
}

export function messageReferenceNumbers(markdown: string): string[] {
  const numbers = new Set<string>();
  replaceReferences(markdown, (_words, number, reference) => {
    numbers.add(number);
    return reference;
  });
  return [...numbers];
}

export function withMessageAddresses(markdown: string, addresses: ReadonlyMap<string, string>): string {
  return replaceReferences(markdown, (words, number) => {
    const address = addresses.get(number);
    return address === undefined ? words : `[${words}](${address})`;
  });
}

export function withoutMessageAddresses(markdown: string): string {
  return markdown.replace(ADDRESSED_REFERENCE_PATTERN, "$1");
}

export function telegramMessageAddress(telegramChatId: string, telegramMessageId: string): string | null {
  if (!GROUP_CHAT_ID_PATTERN.test(telegramChatId)) return null;
  const linkId = -BigInt(telegramChatId) - SUPERGROUP_ID_OFFSET;
  return linkId > 0n ? `https://t.me/c/${linkId}/${telegramMessageId}` : null;
}

/**
 * Such an address can only open a message in a chat the reader already belongs to: it starts no bot
 * and joins no channel, so unlike any other Telegram address it may stand behind other words.
 */
export function isTelegramMessageAddress(url: string): boolean {
  return MESSAGE_ADDRESS_PATTERN.test(url);
}
