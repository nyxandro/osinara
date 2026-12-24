/**
 * Reply buttons as the model writes them: Telegram's own rich-message button markup in the text.
 *
 * Exports:
 * - `ReplyButtonMarkupReading`: the text without any button markup, plus its buttons or the reason
 *   they were refused.
 * - `readReplyButtonMarkup`: reads and removes the markup of one text.
 * - `replyButtonMarkup`: writes stored rows back as markup, for the model or, with a set's token,
 *   for Telegram.
 *
 * Key constructs:
 * - The model writes only what a person sees: the label and an optional color. What a press
 *   carries is the backend's: its own token and the button's index, never the model's `data`.
 * - Answer, link and copy buttons exist here. A link opens only a web page and a copy text must stand
 *   in the message (`reply-button-contract.ts`); a mini app, a login or a switch to another chat
 *   would let text the model read on a page reach a person as an action, so any other type refuses
 *   the whole set.
 * - An offered reminder belongs under an answer in a private chat; every other text that may carry buttons, such
 *   as a reminder or a widget's caption, refuses it (`offers`).
 * - The set is all or nothing: a half-kept set could drop the "no" and leave only the "yes".
 * - Every tag is removed from the text whether the buttons were accepted or not, so markup never
 *   reaches a person as text; the words between the tags stay. Code keeps its literal content, and
 *   code here is exactly what the Markdown parser finds; a tag that only looks as if it stood in
 *   code is read like any other. The rich-message filter trusts less code than that and makes the
 *   button tags it leaves in the rest inert as well.
 * - The usual slips of a model are read as meant: the `data` it copied from the documentation, a
 *   row left open at the very end, buttons without a row, rows on several lines, a row wider than
 *   fits. Presentation only falls back: an unknown style leaves the button uncolored.
 */
import { AppError } from "../app-error.js";
import { REMINDER_OFFER_DRAFT_LABEL, validateReminderOffer } from "../reminder-offers/reminder-offer.js";
import { markdownCodeRanges, readMarkdownTree, walkMarkdownTree } from "../markdown-syntax.js";
import {
  REPLY_BUTTON_CALLBACK_PREFIX,
  REPLY_BUTTON_STYLES,
  REPLY_BUTTONS_MAX,
  REPLY_BUTTONS_ROW_MAX,
  validateReplyButtonCopyText,
  validateReplyButtonLabel,
  validateReplyButtonUrl,
  validateSkipScheduleId,
  type ReplyButton,
  type ReplyButtonColor,
  type ReplyButtonRows,
} from "./reply-button-contract.js";

export interface ReplyButtonMarkupReading {
  /** Why markup present in the text gave no buttons; null when it gave them or there was none. */
  readonly error: AppError | null;
  readonly markdown: string;
  readonly rows: ReplyButtonRows | null;
}

const INVALID_CODE = "AGENT_REPLY_BUTTONS_INVALID";
// Code is replaced by this character before the scan, so no tag can start or end inside it.
const CODE_MASK = "\u0000";
const NOT_CODE = "[^\\u0000]";
// Telegram's documented answer type, and the short spelling a model writes for it.
const ANSWER_TYPES = new Set(["callback", "callback_data"]);
const LINK_TYPE = "url";
// Telegram's name of a copy button, and the short spelling a model writes for it.
const COPY_TYPES = new Set(["copy", "copy_text"]);
// Our own types, never sent to Telegram: a scenario's "read" button (#480) and an offered reminder (#636).
const READ_TYPE = "read";
const REMIND_TYPE = "remind";
const OFFER_ATTRIBUTES = new Set(["about", "at", "color", "data", "style", "type"]);
const COLOR_BY_STYLE: Readonly<Record<string, ReplyButtonColor>> = {
  blue: "blue",
  danger: "red",
  green: "green",
  primary: "blue",
  red: "red",
  success: "green",
};
const TOKEN_PATTERN = new RegExp([
  `<tg-button-row(?![\\w-])(?<rowAttributes>[^>\\u0000\\n]*)>`,
  `<\\/tg-button-row\\s*>`,
  // A label never runs into the next tag, so one unclosed button cannot swallow the rest.
  `<tg-button(?![\\w-])(?<attributes>[^>\\u0000\\n]*)>(?<label>(?:(?!<\\/?tg-button)${NOT_CODE})*?)<\\/tg-button\\s*>`,
  `<\\/?tg-button(?:-row)?(?![\\w-])[^>\\u0000\\n]*>?`,
].join("|"), "giu");
const ATTRIBUTE_PATTERN = /([A-Za-z][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu;
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: "\"",
};

interface RawButton {
  readonly attributes: string;
  readonly label: string;
}

function invalid(message: string): never {
  throw new AppError(INVALID_CODE, message);
}

/** The text with every code range the parser finds replaced by the mask, index for index. */
function maskCode(markdown: string): string {
  let masked = "";
  let position = 0;
  for (const range of markdownCodeRanges(readMarkdownTree(markdown))) {
    if (range.start < position) continue;
    masked += `${markdown.slice(position, range.start)}${CODE_MASK.repeat(range.end - range.start)}`;
    position = range.end;
  }
  return masked + markdown.slice(position);
}

function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/giu, (entity, decimal, hex, name) => {
    if (decimal !== undefined || hex !== undefined) {
      const codePoint = decimal !== undefined ? Number(decimal) : Number.parseInt(hex, 16);
      return codePoint > 0 && codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : entity;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
  });
}

function attributesOf(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of source.matchAll(ATTRIBUTE_PATTERN)) {
    attributes.set(match[1]!.toLowerCase(), decodeEntities(match[2] ?? match[3] ?? match[4] ?? ""));
  }
  return attributes;
}

/** What a button does besides answering: open a page, copy a text the message shows or read a scenario. */
function actionOf(
  attributes: ReadonlyMap<string, string>,
  shownText: string,
): Pick<ReplyButton, "copyText" | "remind" | "skipScheduleId" | "url"> {
  const type = attributes.get("type")?.toLowerCase();
  if (type === undefined || ANSWER_TYPES.has(type)) return {};
  if (type === LINK_TYPE) return { url: validateReplyButtonUrl(attributes.get("url") ?? "") };
  if (COPY_TYPES.has(type)) return { copyText: validateReplyButtonCopyText(attributes.get("text") ?? "", shownText) };
  if (type === READ_TYPE) return { skipScheduleId: validateSkipScheduleId(attributes.get("schedule") ?? "") };
  if (type === REMIND_TYPE) return { remind: validateReminderOffer(attributes.get("at") ?? "", attributes.get("about") ?? "") };
  return invalid(`Кнопка может быть ответом, ссылкой (type="url"), копированием (type="copy_text") или «прочитано» сценария (type="read" schedule="id"); type="${attributes.get("type")}" не поддерживается`);
}

/**
 * An inner straight quote ends `about` early, and nobody would see the cut: the button shows only a date. What is
 * left over between or after the attributes gives it away.
 */
function requireWholeOfferAttributes(source: string, attributes: ReadonlyMap<string, string>): void {
  const leftover = source.replace(ATTRIBUTE_PATTERN, "").replaceAll("/", "").trim();
  if (leftover.length > 0 || [...attributes.keys()].some((name) => !OFFER_ATTRIBUTES.has(name))) {
    invalid("Внутри about кнопки-напоминания не бывает прямых кавычек: пишите «ёлочки»");
  }
}

function toButton(raw: RawButton, shownText: string): ReplyButton {
  const attributes = attributesOf(raw.attributes);
  if (attributes.get("type")?.toLowerCase() === REMIND_TYPE) requireWholeOfferAttributes(raw.attributes, attributes);
  const action = actionOf(attributes, shownText);
  // The application words an offered reminder itself, from its exact time.
  const text = action.remind === undefined
    ? validateReplyButtonLabel(decodeEntities(raw.label).replace(/\s+/gu, " "))
    : REMINDER_OFFER_DRAFT_LABEL;
  const style = attributes.get("style") ?? attributes.get("color");
  const color = style === undefined ? undefined : COLOR_BY_STYLE[style.toLowerCase()];
  return { ...(color === undefined ? {} : { color }), ...action, text };
}

/**
 * What a person reads in the message: its text and code, never a link's address or title, a
 * definition or an image's caption, so a copy button cannot put something there that nobody sees.
 */
function shownTextOf(markdown: string): string {
  const shown: string[] = [];
  walkMarkdownTree(readMarkdownTree(markdown), (node) => {
    if (node.type === "image" || node.type === "imageReference" || node.type === "definition") return;
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code") shown.push(node.value);
  });
  return shown.join("");
}

function toRows(rawRows: readonly (readonly RawButton[])[], shownText: string): ReplyButtonRows {
  const rows = rawRows.map((row) => row.map((raw) => toButton(raw, shownText))).filter((row) => row.length > 0);
  const total = rows.reduce((sum, row) => sum + row.length, 0);
  if (total === 0 || total > REPLY_BUTTONS_MAX) invalid(`Нужно от 1 до ${REPLY_BUTTONS_MAX} кнопок`);
  const seen = new Set<string>();
  for (const button of rows.flat()) {
    // The application words an offered reminder; two of them are told apart by their dates.
    if (button.remind !== undefined) continue;
    const key = button.text.toLowerCase();
    if (seen.has(key)) invalid(`Тексты кнопок не должны повторяться: «${button.text}»`);
    seen.add(key);
  }
  return rows.flatMap((row) => {
    const parts: ReplyButton[][] = [];
    for (let start = 0; start < row.length; start += REPLY_BUTTONS_ROW_MAX) {
      parts.push(row.slice(start, start + REPLY_BUTTONS_ROW_MAX));
    }
    return parts;
  });
}

/** A private-use character the text does not contain, to mark where a tag stood. */
function spanMarker(markdown: string): string {
  for (let codePoint = 0xE000; codePoint <= 0xF8FF; codePoint += 1) {
    const marker = String.fromCodePoint(codePoint);
    if (!markdown.includes(marker)) return marker;
  }
  throw new AppError("AGENT_REPLY_BUTTONS_MARKER_UNAVAILABLE", "Не удалось безопасно убрать разметку кнопок из ответа");
}

/**
 * Removes the tag spans; a line left with nothing but tags goes too, without widening a gap. A tag
 * inside a line leaves a space, so the text on its two sides can never join into a new tag.
 */
function withoutSpans(markdown: string, spans: readonly (readonly [number, number])[]): string {
  const marker = spanMarker(markdown);
  let marked = "";
  let position = 0;
  for (const [start, end] of spans) {
    marked += markdown.slice(position, start) + marker;
    position = end;
  }
  marked += markdown.slice(position);
  const lines: string[] = [];
  let removedAfterBlank = false;
  for (const line of marked.split("\n")) {
    if (!line.includes(marker)) {
      // A removed line between two blank ones would otherwise leave a double gap.
      if (removedAfterBlank && line.trim().length === 0) {
        removedAfterBlank = false;
        continue;
      }
      removedAfterBlank = false;
      lines.push(line);
      continue;
    }
    // Only the spacing around a removed tag closes up; the rest of the line stays as written.
    const spaced = line.replace(new RegExp(`(?:[ \\t]*${marker})+[ \\t]*`, "gu"), " ").trimEnd();
    // A line that began with a tag does not gain an indent from it.
    const rest = line.startsWith(marker) ? spaced.trimStart() : spaced;
    if (rest.trim().length > 0) {
      lines.push(rest);
      removedAfterBlank = false;
      continue;
    }
    removedAfterBlank = removedAfterBlank || (lines.at(-1) ?? "").trim().length === 0;
  }
  // Blank lines go from both ends, but not the indent of the first line: it may make it code.
  return lines.join("\n").replace(/^(?:[ \t]*\n)+/u, "").trimEnd();
}

export function readReplyButtonMarkup(markdown: string, options: { readonly offers: boolean } = { offers: false }): ReplyButtonMarkupReading {
  const scan = maskCode(markdown);
  const spans: [number, number][] = [];
  const rows: RawButton[][] = [];
  let row: RawButton[] | null = null;
  let looseRow: RawButton[] | null = null;
  let problem: string | null = null;
  let last = 0;
  for (const match of scan.matchAll(TOKEN_PATTERN)) {
    const start = match.index;
    const between = scan.slice(last, start);
    const token = match[0];
    last = start + token.length;
    spans.push([start, last]);
    if (between.trim().length > 0) {
      if (row !== null) problem ??= "Внутри ряда кнопок посторонний текст: текст пишется до ряда";
      looseRow = null;
    }
    if (match.groups?.rowAttributes !== undefined) {
      row = [];
      rows.push(row);
      looseRow = null;
    } else if (/^<\/tg-button-row/iu.test(token)) {
      if (row === null) problem ??= "Разметка кнопок не закрыта или закрыта лишний раз";
      row = null;
    } else if (match.groups?.label !== undefined) {
      const button = { attributes: match.groups.attributes ?? "", label: match.groups.label };
      if (row !== null) {
        row.push(button);
      } else {
        if (looseRow === null) {
          looseRow = [];
          rows.push(looseRow);
        }
        looseRow.push(button);
      }
    } else {
      problem ??= "Разметка кнопок не закрыта или закрыта лишний раз";
    }
  }
  if (spans.length === 0) return { error: null, markdown, rows: null };
  if (row !== null && scan.slice(last).trim().length > 0) {
    problem ??= "Внутри ряда кнопок посторонний текст: текст пишется до ряда";
  }
  const text = withoutSpans(markdown, spans);
  try {
    if (problem !== null) invalid(problem);
    const read = toRows(rows, shownTextOf(text));
    if (!options.offers && read.flat().some((button) => button.remind !== undefined)) {
      invalid("Кнопка-напоминание (type=\"remind\") бывает только под ответом на сообщение человека в личном чате: уберите её");
    }
    return { error: null, markdown: text, rows: read };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { error, markdown: text, rows: null };
  }
}

function escapeLabel(text: string): string {
  // A label has no angle brackets; an ampersand would otherwise start an entity.
  return text.replaceAll("&", "&amp;");
}

/** An attribute value as Telegram reads it back: entities for what would end or break it. */
function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("\"", "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll("\n", "&#10;");
}

/**
 * The attributes of a button that opens a page or copies a text, or of a press. A "read" button is
 * pressed like an answer; only the model's own reading names its scenario.
 */
function actionMarkup(button: ReplyButton, press: string): string {
  if (button.url !== undefined) return ` type="url" url="${escapeAttribute(button.url)}"`;
  if (button.copyText !== undefined) return ` type="copy_text" text="${escapeAttribute(button.copyText)}"`;
  if (press === "" && button.remind !== undefined) {
    return ` type="remind" at="${button.remind.at}" about="${escapeAttribute(button.remind.about)}"`;
  }
  if (press === "" && button.skipScheduleId !== undefined) return ` type="read" schedule="${button.skipScheduleId}"`;
  return press;
}

/**
 * Without a token: what the model reads and writes. With one: what Telegram receives. Every button
 * takes an index, so a press names its button in the stored set; only an answer carries one.
 */
export function replyButtonMarkup(rows: ReplyButtonRows, token?: string): string {
  let index = 0;
  return rows.map((row) => {
    const buttons = row.map((button) => {
      const press = actionMarkup(
        button,
        token === undefined ? "" : ` type="callback_data" data="${REPLY_BUTTON_CALLBACK_PREFIX}${token}:${index}"`,
      );
      index += 1;
      const style = button.color === undefined ? "" : ` style="${REPLY_BUTTON_STYLES[button.color]}"`;
      return `<tg-button${press}${style}>${escapeLabel(button.text)}</tg-button>`;
    }).join("");
    return `<tg-button-row>${buttons}</tg-button-row>`;
  }).join("\n");
}
