/**
 * Repair of the HTML tags a model left broken in an answer (#649).
 *
 * Export:
 * - `repairTelegramMarkup`: the text with every wrong tag turned into plain characters, and whether
 *   anything was wrong.
 *
 * Key constructs:
 * - One mistake used to cost the whole message its markup: a block nobody closed showed the reader the
 *   raw tags of every block. Only the wrong tag loses its power here; what is written right stays live.
 * - A collapsible block with a heading that is only not closed is no wrong tag: the sanitizer closes it
 *   at the end, after any code that is still open (`telegram-rich-markdown.ts`).
 * - A tag may be meant as words («тег <details> открывает блок»). Such an opening tag has no heading, so
 *   it takes a closing tag only on its own line and never the one of the real block around it.
 * - Code is found by the Markdown parser and keeps its characters.
 */
import { markdownCodeRanges, readMarkdownTree } from "./markdown-syntax.js";
import { canonicalTelegramRichTag, isCanonicalTelegramRichMoment } from "./telegram-rich-tags.js";

// The filter reads a tag on one line only, so one broken across lines is no tag here either.
const TAG_PATTERN = /<(\/?)(details|summary|u|ins|sub|sup|tg-time|tg-collage|tg-slideshow)([ \t][^<>\n]*)?>/giu;
// The start of a real block up to the end of its heading, when no blank line follows it.
const BLOCK_START_PATTERN = /(<details(?:[ \t][^<>\n]*)?>\s*<summary[ \t]*>(?:(?!<\/summary)[^\n])*<\/summary[ \t]*>)(?![ \t]*\n[ \t]*\n)[ \t]*\n?/giu;
// `open` is the one attribute Telegram documents, in the spellings the sanitizer accepts.
const DETAILS_ATTRIBUTE_PATTERN = /^\s*(?:open(?:\s*=\s*"(?:|open|true)")?)?\s*$/iu;
const GALLERY_TAGS = new Set(["tg-collage", "tg-slideshow"]);
const INLINE_BOUNDARY = new Set(["details", "summary", ...GALLERY_TAGS]);

interface Tag {
  readonly closing: boolean;
  readonly end: number;
  readonly name: string;
  readonly start: number;
  readonly wellFormed: boolean;
}

interface OpenTag {
  /** Of a collapsible block: whether its heading was opened and closed right after it. */
  heading: "closed" | "missing" | "open";
  readonly tag: Tag;
}

function tagsOf(markdown: string): Tag[] {
  const code = markdownCodeRanges(readMarkdownTree(markdown));
  return [...markdown.matchAll(TAG_PATTERN)]
    .filter((match) => !code.some((range) => match.index >= range.start && match.index < range.end))
    .map((match) => {
      const closing = match[1] === "/";
      const name = match[2]!.toLowerCase();
      const attributes = match[3] ?? "";
      return {
        closing,
        end: match.index + match[0].length,
        name,
        start: match.index,
        wellFormed: name.startsWith("tg-")
          ? canonicalTelegramRichTag(match[0]) !== null || isCanonicalTelegramRichMoment(match[0])
          : attributes.trim() === "" || (name === "details" && !closing && DETAILS_ATTRIBUTE_PATTERN.test(attributes)),
      };
    });
}

/** The tags that cannot stand as markup, by walking them the way nested tags must close. */
function wrongTags(markdown: string, tags: readonly Tag[]): Set<Tag> {
  const wrong = new Set<Tag>();
  const open: OpenTag[] = [];
  const drop = (entry: OpenTag | undefined) => {
    if (entry !== undefined) wrong.add(entry.tag);
  };
  const isBlockUsable = (entry: OpenTag) => entry.tag.name === "details" && entry.tag.wellFormed && entry.heading === "closed";

  for (const tag of tags) {
    if (!tag.closing) {
      const parent = open.at(-1);
      const isHeading = tag.name === "summary" && tag.wellFormed && parent?.tag.name === "details" &&
        parent.heading === "missing" && markdown.slice(parent.tag.end, tag.start).trim() === "";
      if (tag.name === "summary" && !isHeading) {
        wrong.add(tag);
        continue;
      }
      if (isHeading) parent.heading = "open";
      if (!tag.wellFormed && tag.name !== "details") {
        wrong.add(tag);
        continue;
      }
      open.push({ heading: "missing", tag });
      continue;
    }

    if (!INLINE_BOUNDARY.has(tag.name)) {
      // An inline tag never reaches over the edge of a heading or a block.
      let index = open.length - 1;
      while (index >= 0 && !INLINE_BOUNDARY.has(open[index]!.tag.name) && open[index]!.tag.name !== tag.name) index -= 1;
      if (index < 0 || open[index]!.tag.name !== tag.name || !tag.wellFormed) {
        wrong.add(tag);
        continue;
      }
      while (open.length > index + 1) drop(open.pop());
      open.pop();
      continue;
    }

    while (open.length > 0 && !INLINE_BOUNDARY.has(open.at(-1)!.tag.name)) drop(open.pop());
    if (GALLERY_TAGS.has(tag.name)) {
      if (open.at(-1)?.tag.name === tag.name && tag.wellFormed) open.pop();
      else wrong.add(tag);
      continue;
    }
    if (tag.name === "summary") {
      // A block named inside the heading («Тег <details> в ответе») is words, not a block.
      if (open.some((entry) => entry.tag.name === "summary")) while (open.at(-1)!.tag.name === "details") drop(open.pop());
      const heading = open.at(-1);
      if (heading?.tag.name !== "summary" || !tag.wellFormed) {
        wrong.add(tag);
        continue;
      }
      open.pop();
      open.at(-1)!.heading = "closed";
      continue;
    }

    // A closing tag of a block: a heading nobody closed spoils its block, words named as tags step aside.
    let matched: OpenTag | undefined;
    while (open.length > 0) {
      const entry = open.pop()!;
      if (entry.tag.name === "details" && isBlockUsable(entry)) {
        matched = entry;
        break;
      }
      drop(entry);
      const sameLine = entry.tag.name === "details" && !markdown.slice(entry.tag.end, tag.start).includes("\n");
      const spoiled = entry.tag.name === "details" && entry.heading === "open";
      if (sameLine || spoiled) break;
    }
    if (matched === undefined || !tag.wellFormed) wrong.add(tag);
    if (matched !== undefined && !tag.wellFormed) drop(matched);
  }
  for (const entry of open) if (!isBlockUsable(entry)) drop(entry);
  return wrong;
}

/**
 * A blank line after every heading of a block. Without one Markdown reads what follows as raw HTML and
 * sees no code there, so a tag shown in a code block would count as a live one; the sanitizer puts the
 * same line there later. Each heading may reveal code that holds the next, so the text is read again.
 */
function withSeparatedHeadings(markdown: string): string {
  let text = markdown;
  let from = 0;
  for (;;) {
    const code = markdownCodeRanges(readMarkdownTree(text));
    BLOCK_START_PATTERN.lastIndex = from;
    let match = BLOCK_START_PATTERN.exec(text);
    while (match !== null && code.some((range) => match!.index >= range.start && match!.index < range.end)) match = BLOCK_START_PATTERN.exec(text);
    if (match === null) return text;
    const end = match.index + match[0].length;
    if (text.slice(end).trim() === "") return text;
    text = `${text.slice(0, match.index)}${match[1]}\n\n${text.slice(end)}`;
    from = match.index + match[1]!.length;
  }
}

export function repairTelegramMarkup(written: string): { readonly markdown: string; readonly repaired: boolean } {
  if (!written.includes("<")) return { markdown: written, repaired: false };
  const markdown = withSeparatedHeadings(written);
  const tags = tagsOf(markdown);
  const wrong = wrongTags(markdown, tags);
  if (wrong.size === 0) return { markdown, repaired: false };
  let text = markdown;
  for (const tag of [...wrong].sort((left, right) => right.start - left.start)) {
    text = `${text.slice(0, tag.start)}&lt;${text.slice(tag.start + 1, tag.end - 1)}&gt;${text.slice(tag.end)}`;
  }
  // A tag turned into text may change what is code after it, so the text is read until it settles.
  return { markdown: repairTelegramMarkup(text).markdown, repaired: true };
}
