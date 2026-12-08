/**
 * Plain-text form of a saved scheduled group-history window (`chat.txt`).
 *
 * Exports:
 * - `ScheduledGroupHistorySkipReason`: why an attachment is named in the text but not saved.
 * - `ScheduledGroupHistoryFileLine`: what the text says about a message's attachment.
 * - `ScheduledGroupHistoryTextMessage`: one whole message with its topic and attachment outcome.
 * - `formatScheduledGroupHistoryText`: one line per message, in the scenario's time zone, verbatim; a message's
 *   further lines are indented.
 */
import { AGENT_DISPLAY_NAME } from "../agent-name.js";
import type { ScheduledGroupHistoryEntry } from "./scheduled-group-history-chunker.js";

export type ScheduledGroupHistorySkipReason =
  /** The agent's own sent file: the journal keeps no Telegram file to download. */
  | "no_telegram_copy"
  | "telegram_failure"
  /** Over the 20 MB Telegram lets a bot download. */
  | "too_large";

export type ScheduledGroupHistoryFileLine =
  | { readonly kind: "saved"; readonly path: string }
  | {
      readonly kind: "skipped";
      readonly name: string;
      readonly reason: ScheduledGroupHistorySkipReason;
      readonly size: number | null;
    };

export interface ScheduledGroupHistoryTextMessage extends Omit<ScheduledGroupHistoryEntry, "contentPart"> {
  readonly file: ScheduledGroupHistoryFileLine | null;
  readonly threadId: string | null;
}

const MEGABYTE = 1024 * 1024;
const LINE_BREAK = /\r\n|\r|\n/gu;
const CONTINUATION_INDENT = "  ";

const ACTOR_LABELS: Readonly<Record<ScheduledGroupHistoryEntry["actor"], string>> = {
  agent_self: AGENT_DISPLAY_NAME,
  telegram_bot: "бот",
  telegram_channel: "канал",
  user: "участник",
};

// Kinds from `telegramMessageKind`; text, photo and document show through their text and file.
const KIND_LABELS: Readonly<Record<string, string>> = {
  animation: "гифка",
  audio: "аудио",
  checklist: "чек-лист",
  contact: "контакт",
  dice: "кубик",
  game: "игра",
  gift: "подарок",
  giveaway: "розыгрыш",
  invoice: "счёт",
  live_photo: "живое фото",
  location: "место",
  paid_media: "платный контент",
  poll: "опрос",
  sticker: "стикер",
  story: "история",
  unique_gift: "подарок",
  venue: "место",
  video: "видео",
  video_note: "видеокружок",
  voice: "голосовое",
};
const UNLABELLED_KINDS = new Set(["document", "other", "photo", "text"]);

function localMinuteFormatter(timeZone: string): (iso: string) => string {
  const format = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric",
  });
  return (iso) => {
    const parts = Object.fromEntries(format.formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  };
}

function authorName(message: ScheduledGroupHistoryTextMessage): string {
  // A name is one line too: a line break in it would start a line that passes for another message.
  const name = message.displayName?.replace(LINE_BREAK, " ").trim() || null;
  const handle = message.username ? `@${message.username}` : null;
  if (name !== null && handle !== null) return `${name} (${handle})`;
  return name ?? handle ?? ACTOR_LABELS[message.actor];
}

function megabytes(size: number): string {
  return `${(size / MEGABYTE).toFixed(1).replace(".", ",")} МБ`;
}

function fileMarker(file: ScheduledGroupHistoryFileLine): string {
  if (file.kind === "saved") return `[файл: ${file.path}]`;
  switch (file.reason) {
    case "too_large":
      return `[файл не скачан: «${file.name}»${file.size === null ? "" : `, ${megabytes(file.size)}`} — больше 20 МБ, ограничение Telegram]`;
    case "telegram_failure":
      return `[файл не скачан: «${file.name}» — ошибка Telegram]`;
    case "no_telegram_copy":
      return `[файл не скачан: «${file.name}» — отправлен ботом, копии в Telegram нет]`;
  }
}

function messageBody(message: ScheduledGroupHistoryTextMessage): string {
  const kind = UNLABELLED_KINDS.has(message.kind) ? null : `[${KIND_LABELS[message.kind] ?? message.kind}]`;
  const parts = [kind, message.file === null ? null : fileMarker(message.file), message.content || null]
    .filter((part): part is string => part !== null);
  // Every line of the file that starts at its edge is a message: text inside one cannot pass for another's.
  return parts.length > 0 ? parts.join(" ").replace(LINE_BREAK, `\n${CONTINUATION_INDENT}`) : "[сообщение без текста]";
}

export function formatScheduledGroupHistoryText(input: {
  readonly messages: readonly ScheduledGroupHistoryTextMessage[];
  readonly timeZone: string;
  readonly windowEnd: string;
  readonly windowStart: string;
}): string {
  const localMinute = localMinuteFormatter(input.timeZone);
  const heading = `Переписка группы с ${localMinute(input.windowStart)} по ${localMinute(input.windowEnd)} (${input.timeZone})`;
  const lines = input.messages.map((message) => {
    const reply = message.replyToSequence === null ? "" : `, ответ на #${message.replyToSequence}`;
    const topic = message.threadId === null ? "" : `, тема ${message.threadId}`;
    return `[${localMinute(message.sentAt)}] #${message.sequence} ${authorName(message)}${reply}${topic}: ${messageBody(message)}`;
  });
  return [heading, "", ...lines].join("\n");
}
