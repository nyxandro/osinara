/**
 * Inbound Telegram update parsing and the model-visible Telegram context block.
 *
 * Exports:
 * - Channel-owned shapes of messages, callbacks, chats, users and attachments.
 * - `parseTelegramUpdate`, `parseTelegramChatType`, `formatTelegramContextBlock`.
 *
 * A forum topic is read only from an explicit topic message (`is_topic_message`). Telegram also
 * sets `message_thread_id` on ordinary replies, and that pseudo thread must not split a chat into
 * topics. The opening of the topic, which Telegram puts into every ordinary message of it as the
 * message replied to, is no reply either.
 * Contains code adapted from eve 0.40.0 (Apache-2.0); see THIRD_PARTY_NOTICES.md.
 */
import { TELEGRAM_MAX_INBOUND_ATTACHMENT_BYTES } from "../../config.js";
import { isNonEmptyString, isObject } from "../json.js";

/**
 * Telegram chat types the channel recognizes. Note: the channel parses
 * `channel` updates but never dispatches them to the agent.
 */
export type TelegramChatType = "channel" | "group" | "private" | "supergroup";

/** Telegram user metadata that inbound messages and callbacks carry. */
export interface TelegramUser {
  readonly firstName?: string;
  readonly id: string;
  readonly isBot: boolean;
  readonly languageCode?: string;
  readonly lastName?: string;
  readonly username?: string;
}

/** Telegram chat metadata that inbound messages carry. */
export interface TelegramChat {
  readonly id: string;
  readonly title?: string;
  readonly type: TelegramChatType;
  readonly username?: string;
}

/**
 * Inbound Telegram file attachment. An `animation` is a GIF's own file (an H.264 MP4 or a GIF); its
 * name and media type are those of the still the workspace receives in its place.
 */
export interface TelegramAttachment {
  readonly fileId: string;
  readonly fileName?: string;
  readonly fileUniqueId?: string;
  readonly height?: number;
  readonly kind: "animation" | "document" | "photo";
  readonly mediaType?: string;
  readonly size?: number;
  readonly width?: number;
}

/** Minimal Telegram message representation nested on replies/callbacks. */
export interface TelegramMessageReference {
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly messageId: string;
  readonly messageThreadId?: number;
}

/**
 * Channel-owned representation of one inbound Telegram message. `text` and
 * `caption` default to `""` (never undefined), and `attachments` is always an
 * array (possibly empty).
 */
export interface TelegramMessage {
  readonly attachments: readonly TelegramAttachment[];
  readonly caption: string;
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly messageId: string;
  readonly messageThreadId?: number;
  readonly raw: Record<string, unknown>;
  readonly replyToMessage?: TelegramMessageReference;
  readonly text: string;
}

/** Channel-owned representation of one inbound Telegram callback query. */
export interface TelegramCallbackQuery {
  readonly data?: string;
  readonly from: TelegramUser;
  readonly id: string;
  readonly message?: TelegramMessageReference;
  readonly raw: Record<string, unknown>;
}

/**
 * Discriminated union of inbound updates the channel handles. Switch on `kind`:
 * `"message"` carries `message`, `"callback_query"` carries `callbackQuery`.
 */
export type TelegramUpdate =
  | { readonly kind: "callback_query"; readonly callbackQuery: TelegramCallbackQuery }
  | { readonly kind: "message"; readonly message: TelegramMessage };

/**
 * What {@link formatTelegramContextBlock} renders: only what changes from one message to the next.
 * The block repeats in every turn of the history, so constants of the chat (its id, type, title, the
 * bot's and the author's identity) are left out; the mode block states the chat's environment.
 */
export interface TelegramInboundContext {
  readonly messageId: string;
  readonly messageThreadId?: number;
}

/** Parses one JSON-decoded Telegram update payload. */
export function parseTelegramUpdate(value: unknown): TelegramUpdate | null {
  if (!isObject(value)) return null;

  const message = parseTelegramMessage(value.message);
  if (message !== null) return { kind: "message", message };

  const callbackQuery = parseTelegramCallbackQuery(value.callback_query);
  if (callbackQuery !== null) return { callbackQuery, kind: "callback_query" };

  return null;
}

/** Renders one {@link TelegramInboundContext} as a deterministic `<telegram_context>` block. */
export function formatTelegramContextBlock(context: TelegramInboundContext): string {
  const lines = [
    "<telegram_context>",
    `message_id: ${context.messageId}`,
    ...(context.messageThreadId !== undefined
      ? [`message_thread_id: ${context.messageThreadId}`]
      : []),
    "</telegram_context>",
  ];
  return lines.join("\n");
}

function parseTelegramMessage(value: unknown): TelegramMessage | null {
  if (!isObject(value)) return null;
  const chat = parseTelegramChat(value.chat);
  const messageId = numberLikeToString(value.message_id);
  if (!chat || !messageId) return null;

  return {
    attachments: parseAttachments(value),
    caption: typeof value.caption === "string" ? value.caption : "",
    chat,
    from: parseTelegramUser(value.from),
    messageId,
    messageThreadId: explicitTopicId(value),
    raw: value,
    replyToMessage: isTopicOpening(value.reply_to_message) ? undefined : parseMessageReference(value.reply_to_message),
    text: typeof value.text === "string" ? value.text : "",
  };
}

function parseTelegramCallbackQuery(value: unknown): TelegramCallbackQuery | null {
  if (!isObject(value) || !isNonEmptyString(value.id)) return null;
  const from = parseTelegramUser(value.from);
  if (!from) return null;
  return {
    data: typeof value.data === "string" ? value.data : undefined,
    from,
    id: value.id,
    message: parseMessageReference(value.message),
    raw: value,
  };
}

function isTopicOpening(value: unknown): boolean {
  return isObject(value) && value.forum_topic_created !== undefined;
}

function parseMessageReference(value: unknown): TelegramMessageReference | undefined {
  if (!isObject(value)) return undefined;
  const chat = parseTelegramChat(value.chat);
  const messageId = numberLikeToString(value.message_id);
  if (!chat || !messageId) return undefined;
  return {
    chat,
    from: parseTelegramUser(value.from),
    messageId,
    messageThreadId: explicitTopicId(value),
  };
}

function parseTelegramChat(value: unknown): TelegramChat | null {
  if (!isObject(value)) return null;
  const id = numberLikeToString(value.id);
  const type = parseTelegramChatType(value.type);
  if (!id || !type) return null;
  return {
    id,
    title: typeof value.title === "string" ? value.title : undefined,
    type,
    username: typeof value.username === "string" ? value.username : undefined,
  };
}

function parseTelegramUser(value: unknown): TelegramUser | undefined {
  if (!isObject(value)) return undefined;
  const id = numberLikeToString(value.id);
  if (!id) return undefined;
  return {
    firstName: typeof value.first_name === "string" ? value.first_name : undefined,
    id,
    isBot: value.is_bot === true,
    languageCode: typeof value.language_code === "string" ? value.language_code : undefined,
    lastName: typeof value.last_name === "string" ? value.last_name : undefined,
    username: typeof value.username === "string" ? value.username : undefined,
  };
}

/**
 * A sticker, a GIF, a video, a video note or a song cover reaches vision through a still: a static
 * sticker is a WEBP picture itself, the rest come with a JPEG preview. The still stands in for the
 * file, so the message keeps the single attachment a group journal entry holds.
 * A GIF's preview is the sender's to give (Bot API `Animation.thumbnail`), and many come without
 * one, so a GIF is read from its own file and the workspace receives its middle frame
 * (`lib/attachments/animation-still.ts`); only a file too large for a bot to download falls back to
 * Telegram's preview.
 */
const PREVIEWED_MEDIA_FIELDS = ["sticker", "animation", "video", "video_note", "audio"] as const;

function parseAnimationFile(media: Record<string, unknown>): TelegramAttachment | null {
  if (typeof media.file_id !== "string" || media.file_id.length === 0) return null;
  const size = typeof media.file_size === "number" ? media.file_size : undefined;
  if (size !== undefined && size > TELEGRAM_MAX_INBOUND_ATTACHMENT_BYTES && isObject(media.thumbnail)) return null;
  return {
    fileId: media.file_id,
    fileName: "preview.jpg",
    fileUniqueId: typeof media.file_unique_id === "string" ? media.file_unique_id : undefined,
    height: typeof media.height === "number" ? media.height : undefined,
    kind: "animation",
    mediaType: "image/jpeg",
    size,
    width: typeof media.width === "number" ? media.width : undefined,
  };
}

function parseMediaPreview(value: Record<string, unknown>): TelegramAttachment | null {
  for (const field of PREVIEWED_MEDIA_FIELDS) {
    const media = value[field];
    if (!isObject(media)) continue;
    const animation = field === "animation" ? parseAnimationFile(media) : null;
    if (animation !== null) return animation;
    const staticSticker = field === "sticker" && media.is_animated === false && media.is_video === false;
    const still = staticSticker ? media : media.thumbnail;
    if (!isObject(still) || typeof still.file_id !== "string" || still.file_id.length === 0) return null;
    return {
      fileId: still.file_id,
      fileName: staticSticker ? "sticker.webp" : "preview.jpg",
      fileUniqueId: typeof still.file_unique_id === "string" ? still.file_unique_id : undefined,
      height: typeof still.height === "number" ? still.height : undefined,
      kind: "photo",
      mediaType: staticSticker ? "image/webp" : "image/jpeg",
      size: typeof still.file_size === "number" ? still.file_size : undefined,
      width: typeof still.width === "number" ? still.width : undefined,
    };
  }
  return null;
}

function parseAttachments(value: Record<string, unknown>): TelegramAttachment[] {
  if (PREVIEWED_MEDIA_FIELDS.some((field) => isObject(value[field]))) {
    const preview = parseMediaPreview(value);
    return preview === null ? [] : [preview];
  }
  const attachments: TelegramAttachment[] = [];

  const photo = parseLargestPhoto(value.photo);
  if (photo !== null) attachments.push(photo);

  const document = parseDocument(value.document);
  if (document !== null) attachments.push(document);

  return attachments;
}

function parseLargestPhoto(value: unknown): TelegramAttachment | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const photos = value
    .filter(isObject)
    .map((photo) => ({
      fileId: typeof photo.file_id === "string" ? photo.file_id : "",
      fileUniqueId: typeof photo.file_unique_id === "string" ? photo.file_unique_id : undefined,
      height: typeof photo.height === "number" ? photo.height : undefined,
      size: typeof photo.file_size === "number" ? photo.file_size : undefined,
      width: typeof photo.width === "number" ? photo.width : undefined,
    }))
    .filter((photo) => photo.fileId.length > 0)
    .sort((a, b) => scorePhoto(b) - scorePhoto(a));
  const selected = photos[0];
  if (!selected) return null;
  return {
    fileId: selected.fileId,
    fileName: "photo.jpg",
    fileUniqueId: selected.fileUniqueId,
    height: selected.height,
    kind: "photo",
    mediaType: "image/jpeg",
    size: selected.size,
    width: selected.width,
  };
}

function parseDocument(value: unknown): TelegramAttachment | null {
  if (!isObject(value) || typeof value.file_id !== "string") return null;
  return {
    fileId: value.file_id,
    fileName: typeof value.file_name === "string" ? value.file_name : undefined,
    fileUniqueId: typeof value.file_unique_id === "string" ? value.file_unique_id : undefined,
    kind: "document",
    mediaType: typeof value.mime_type === "string" ? value.mime_type : undefined,
    size: typeof value.file_size === "number" ? value.file_size : undefined,
  };
}

function scorePhoto(photo: {
  readonly height?: number;
  readonly size?: number;
  readonly width?: number;
}) {
  if (photo.size !== undefined) return photo.size;
  return (photo.width ?? 0) * (photo.height ?? 0);
}

/** Parses the Telegram chat types the runtime recognizes from inbound and send responses. */
export function parseTelegramChatType(value: unknown): TelegramChatType | null {
  if (value === "channel" || value === "group" || value === "private" || value === "supergroup") {
    return value;
  }
  return null;
}

function explicitTopicId(value: Record<string, unknown>): number | undefined {
  return value.is_topic_message === true && typeof value.message_thread_id === "number"
    ? value.message_thread_id
    : undefined;
}

function numberLikeToString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}
