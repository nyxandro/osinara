/**
 * The model's choice of where a group answer lands: under another message or under none.
 *
 * Exports:
 * - `TELEGRAM_STANDALONE_DIRECTIVE`: service marker of an answer sent without a reply.
 * - `telegramReplyDirective`: service marker of an answer placed under a named message (#652).
 * - `TelegramStandaloneReading`: answer text without the markers, plus what they asked for.
 * - `readTelegramStandaloneDirective`: reads and removes the markers.
 *
 * Key construct:
 * - A group answer replies to the triggering message by default. Text written for other people,
 *   such as an announcement a member asked for, reads wrong as a reply to that member, so the
 *   model may opt out or name another message of the chat by its record number. The choice changes
 *   only the reply link, never the chat or topic; whether the number is good is the channel's check.
 * - A named message says more than "no reply", so it wins; of several the first counts.
 * - A marker is transport syntax and never reaches a person: any occurrence outside code counts
 *   and is removed. Fenced and indented code keeps its literal content.
 */
import { isIndentedCodeLine, nextFenceState, type FenceState } from "./markdown-code-fence.js";
import { MESSAGE_NUMBER_PATTERN } from "./message-links/message-reference.js";

export const TELEGRAM_STANDALONE_DIRECTIVE = "[[no-reply]]";

export function telegramReplyDirective(messageNumber: string): string {
  return `[[reply:#${messageNumber}]]`;
}

// A reply marker with something else in place of the number is still transport syntax and goes too.
const DIRECTIVE_SOURCE = "\\[\\[(?:no-reply|reply:[^\\[\\]\\n]*)\\]\\]";
const DIRECTIVE_LINE_PATTERN = new RegExp(`^${DIRECTIVE_SOURCE}[ \\t\\r]*$`, "u");
const INLINE_DIRECTIVE_PATTERN = new RegExp(DIRECTIVE_SOURCE, "gu");
const REPLY_TARGET_PATTERN = /^\[\[reply:\s*#?(\d+)\s*\]\]$/u;

export interface TelegramStandaloneReading {
  readonly markdown: string;
  /** The record number of the message to answer; absent when the model named none. */
  readonly replyTo?: string;
  readonly standalone: boolean;
}

function replyTarget(directive: string): string | undefined {
  const number = REPLY_TARGET_PATTERN.exec(directive)?.[1];
  return number !== undefined && MESSAGE_NUMBER_PATTERN.test(number) ? number : undefined;
}

export function readTelegramStandaloneDirective(markdown: string): TelegramStandaloneReading {
  const lines: string[] = [];
  let standalone = false;
  let replyTo: string | undefined;
  let fence: FenceState | null = null;
  let afterBlankMarkerLine = false;
  for (const line of markdown.split("\n")) {
    // A marker line between two paragraphs must not leave a wider gap than the author wrote.
    const skipBlank = afterBlankMarkerLine && line.trim().length === 0;
    afterBlankMarkerLine = false;
    if (skipBlank) continue;
    const openFence = fence;
    fence = nextFenceState(line, fence);
    const directives = openFence || fence || isIndentedCodeLine(line) ? [] : line.match(INLINE_DIRECTIVE_PATTERN) ?? [];
    if (directives.length === 0) {
      lines.push(line);
      continue;
    }
    for (const directive of directives) {
      if (directive === TELEGRAM_STANDALONE_DIRECTIVE) standalone = true;
      else replyTo ??= replyTarget(directive);
    }
    // A whole-line marker leaves no blank line behind; an inline one leaves the text around it.
    if (DIRECTIVE_LINE_PATTERN.test(line)) {
      afterBlankMarkerLine = (lines.at(-1) ?? "").trim().length === 0;
      continue;
    }
    lines.push(line.replace(INLINE_DIRECTIVE_PATTERN, "").replace(/[ \t]{2,}/gu, " ").trimEnd());
  }
  const markdownWithout = lines.join("\n").trim();
  return replyTo === undefined
    ? { markdown: markdownWithout, standalone }
    : { markdown: markdownWithout, replyTo, standalone: false };
}
