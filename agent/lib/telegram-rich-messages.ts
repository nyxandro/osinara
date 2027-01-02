/**
 * Native Telegram Rich Message transport for model-authored output.
 *
 * Exports:
 * - `sendTelegramRichMessageDraft`: shows the answer written so far as Telegram's draft in a private
 *   chat; `TelegramDraftOutcome` says whether Telegram took it and how long to wait if not.
 * - `postTelegramRichMessage`: persists completed rich output and records group anchors.
 * - `SentTelegramMessage`: confirmed Telegram identity for each delivered rich chunk.
 * - `TelegramRichMediaUpload`: a file uploaded with a chunk and placed by its media block.
 * - `SentRichMedia`: the Telegram file an upload became, which a later edit must name again.
 * - `richMediaLinkKind`: the `tg://` link a file of each kind is placed by.
 * - `richMediaBlockLines`: the `tg://` media blocks of a text, each on a line of its own, outside code.
 * - `telegramRichMessageRequest`, `sentRichMediaOf`: the request of a rich message with its files and
 *   the Telegram files they became, for a sender with its own transport (a reminder).
 * - `isTelegramRichMessageRefusal`: a definitive refusal of the message, told apart from a failure
 *   whose outcome is unknown.
 *
 * Key constructs:
 * - One stable non-zero draft ID per private chat/topic and turn.
 * - Telegram Bot API 10.1 `sendRichMessageDraft` and `sendRichMessage` validation. A draft is
 *   presentation: its refusal is returned to the presenter that paces it, never logged here.
 * - Final-delivery ambiguity diagnostics without automatic retries.
 * - First-chunk group replies anchored to a verified inbound message.
 * - A chunk with files goes as one multipart request: Bot API 10.2 `InputRichMessage.media` names
 *   each `tg://` media block of the text and points at its `attach://` part. Telegram reads the files
 *   before it answers, so the upload has its own longer timeout.
 */
import { createHash } from "node:crypto";

import { callTelegramApi, type TelegramApiResponse } from "../runtime/telegram/api.js";
import type { TelegramChannelState, TelegramHandle } from "../runtime/telegram/channel-types.js";
import type { TelegramChatType } from "../runtime/telegram/inbound.js";

import { TELEGRAM_API_REQUEST_TIMEOUT_MS, TELEGRAM_RICH_MEDIA_UPLOAD_TIMEOUT_MS } from "../config.js";
import { AppError } from "./app-error.js";
import { errorCauseFields } from "./error-cause.js";
import { markdownCodeRanges, readMarkdownTree } from "./markdown-syntax.js";
import type { TelegramReplyParameters } from "./telegram-reply.js";
import { formatTelegramRichMessages } from "./telegram-rich-markdown.js";

const TELEGRAM_DRAFT_ID_MODULUS = 2_147_483_647;
const TELEGRAM_CHAT_TYPES = new Set<TelegramChatType>([
  "channel",
  "group",
  "private",
  "supergroup",
]);

type TelegramRichTarget = Pick<
  TelegramHandle,
  "chatId" | "chatType" | "messageThreadId"
>;

type TelegramRichAnchorState = Pick<
  TelegramChannelState,
  "chatType" | "conversationId"
>;
type TelegramApiBody = NonNullable<
  Parameters<typeof callTelegramApi>[0]["body"]
>;

export type TelegramDraftOutcome =
  | { readonly ok: true }
  | { readonly description?: string; readonly ok: false; readonly providerStatus: number; readonly retryAfterSeconds?: number };

export interface SentTelegramMessage {
  readonly chatType: TelegramChatType;
  /** The Telegram file each uploaded media id became; set for a rich chunk sent with files. */
  readonly media?: readonly SentRichMedia[];
  readonly messageId: string;
  /**
   * Files Telegram refused for good: the message went without them, a line in place of each
   * (`withRefusedFiles`), so a later edit must rewrite those words, not the ones with the files.
   */
  readonly refusedFiles?: readonly TelegramRichMediaUpload[];
}

/** An uploaded file as Telegram now holds it: an edit of the message must name it again. */
export interface SentRichMedia {
  readonly fileId: string;
  readonly id: string;
  readonly kind: TelegramRichMediaUpload["kind"];
}

/** A file uploaded with a rich message and placed in it by a `tg://` media block (`richMediaLinkKind`). */
export interface TelegramRichMediaUpload {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly id: string;
  readonly kind: "animation" | "audio" | "document" | "photo" | "video";
  readonly mediaType: string;
  readonly sha256: string;
}

function draftId(target: TelegramRichTarget, turnId: string): number {
  const thread =
    target.messageThreadId === undefined ? "" : String(target.messageThreadId);
  const digest = createHash("sha256")
    .update(target.chatId)
    .update(":")
    .update(thread)
    .update(":")
    .update(turnId)
    .digest();
  return (digest.readUInt32BE(0) % TELEGRAM_DRAFT_ID_MODULUS) + 1;
}

function requireTelegramBotToken(): string {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    throw new AppError(
      "AGENT_TELEGRAM_RICH_CONFIG_MISSING",
      "Не задан Telegram bot token для отправки форматированного ответа",
    );
  }
  return botToken;
}

function numericChatId(
  target: TelegramRichTarget,
  privateOnly: boolean,
): number | string {
  const numeric = Number(target.chatId);
  if (
    Number.isSafeInteger(numeric) &&
    numeric !== 0 &&
    (!privateOnly || numeric > 0)
  ) {
    return numeric;
  }
  if (!privateOnly && /^@[A-Za-z][A-Za-z0-9_]{3,}$/u.test(target.chatId)) {
    return target.chatId;
  }
  throw new AppError(
    "AGENT_TELEGRAM_RICH_CHAT_ID_INVALID",
    "Telegram передал некорректный идентификатор чата",
  );
}

function telegramRichFetch(timeoutMs: number) {
  return (request: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;
    return fetch(request, { ...init, signal });
  };
}

const TELEGRAM_BAD_REQUEST_STATUS = 400;
const TELEGRAM_SERVER_ERROR_STATUS = 500;
const TELEGRAM_DESCRIPTION_MAX_LENGTH = 200;

function addStableErrorCode(error: Error, code: string): void {
  // DOMException exposes a getter-only message, so attach diagnostics without replacing the cause.
  Object.defineProperty(error, "message", {
    configurable: true,
    value: `${code}: ${error.message}`,
    writable: true,
  });
}

async function requestTelegramRichApi(
  payload: { readonly body: TelegramApiBody } | { readonly form: FormData },
): Promise<TelegramApiResponse> {
  const method = "sendRichMessage";
  const transportCode = "AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_AMBIGUOUS";
  let response: TelegramApiResponse;
  try {
    response = await callTelegramApi({
      ...payload,
      botToken: requireTelegramBotToken(),
      fetch: telegramRichFetch("form" in payload ? TELEGRAM_RICH_MEDIA_UPLOAD_TIMEOUT_MS : TELEGRAM_API_REQUEST_TIMEOUT_MS),
      method,
    });
  } catch (error) {
    // A final network failure is ambiguous because Telegram may have accepted the message.
    console.error(
      JSON.stringify({
        code: transportCode,
        ...errorCauseFields(error),
        method,
      }),
    );
    if (error instanceof Error) addStableErrorCode(error, transportCode);
    throw error;
  }

  if (
    response.ok &&
    typeof response.body === "object" &&
    response.body !== null &&
    "ok" in response.body &&
    response.body.ok === true
  ) {
    return response;
  }
  const description = telegramDescription(response);
  // A server error of Telegram's own may come after it accepted the message (17.11.2026: a 504 for a
  // message the person received): the outcome is unknown, and nothing may send it again by itself.
  if (response.status >= TELEGRAM_SERVER_ERROR_STATUS) {
    const unknownCode = "AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_AMBIGUOUS";
    console.error(JSON.stringify({ code: unknownCode, method, providerStatus: response.status, ...(description === null ? {} : { description }) }));
    throw new AppError(
      unknownCode,
      "Telegram не подтвердил форматированный ответ: он мог дойти. Проверьте чат, прежде чем повторять запрос",
      { details: { providerStatus: response.status, ...(description === null ? {} : { description }) } },
    );
  }
  const rejectionCode = "AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED";
  console.error(
    JSON.stringify({
      code: rejectionCode,
      method,
      providerStatus: response.status,
      ...(description === null ? {} : { description }),
    }),
  );
  throw new AppError(
    rejectionCode,
    "Telegram не принял форматированный ответ. Попробуйте отправить запрос ещё раз",
    { details: { providerStatus: response.status, ...(description === null ? {} : { description }) } },
  );
}

/**
 * Telegram's own reason names what it refused. It is an error text, but it may quote a tag of the
 * message, so only its start is kept.
 */
function telegramDescription(response: TelegramApiResponse): string | null {
  return typeof response.body === "object" && response.body !== null &&
    "description" in response.body && typeof response.body.description === "string"
    ? response.body.description.slice(0, TELEGRAM_DESCRIPTION_MAX_LENGTH)
    : null;
}

function retryAfterSeconds(response: TelegramApiResponse): number | undefined {
  const parameters = typeof response.body === "object" && response.body !== null && "parameters" in response.body
    ? response.body.parameters
    : undefined;
  const value = typeof parameters === "object" && parameters !== null && "retry_after" in parameters
    ? parameters.retry_after
    : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Whether Telegram refused the message itself (HTTP 400): it was not delivered, so a changed
 * message may go instead without any risk of a duplicate. A rate limit, a server error or a lost
 * response is never such a refusal.
 */
export function isTelegramRichMessageRefusal(error: unknown): boolean {
  return error instanceof AppError && error.code === "AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED" &&
    error.details?.providerStatus === TELEGRAM_BAD_REQUEST_STATUS;
}


function requireSentMessage(
  response: TelegramApiResponse,
): SentTelegramMessage {
  const body = response.body as {
    result?: {
      chat?: { type?: unknown };
      message_id?: unknown;
    };
  };
  const messageId = body.result?.message_id;
  const chatType = body.result?.chat?.type;
  if (
    Number.isSafeInteger(messageId) &&
    Number(messageId) > 0 &&
    typeof chatType === "string" &&
    TELEGRAM_CHAT_TYPES.has(chatType as TelegramChatType)
  ) {
    return {
      chatType: chatType as TelegramChatType,
      messageId: String(messageId),
    };
  }
  console.error(
    JSON.stringify({
      code: "AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_AMBIGUOUS",
      method: "sendRichMessage",
      providerStatus: response.status,
    }),
  );
  throw new AppError(
    "AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_AMBIGUOUS",
    "Telegram принял запрос, но не подтвердил идентификатор отправленного сообщения",
  );
}

function richTargetFields(
  target: TelegramRichTarget,
  privateOnly: boolean,
  replyParameters?: TelegramReplyParameters,
): TelegramApiBody {
  return {
    chat_id: numericChatId(target, privateOnly),
    ...(target.messageThreadId === undefined
      ? {}
      : { message_thread_id: target.messageThreadId }),
    ...(replyParameters === undefined
      ? {}
      : { reply_parameters: replyParameters }),
  };
}

function richBody(
  target: TelegramRichTarget,
  richMessage: TelegramApiBody,
  privateOnly: boolean,
  replyParameters?: TelegramReplyParameters,
): TelegramApiBody {
  return { ...richTargetFields(target, privateOnly, replyParameters), rich_message: richMessage };
}

/**
 * The answer written so far as Telegram's draft in a private chat. Drafts of one turn and topic
 * share an id, so each update replaces the previous one; a sent message removes the draft.
 */
export async function sendTelegramRichMessageDraft(
  target: TelegramRichTarget,
  turnId: string,
  markdown: string,
): Promise<TelegramDraftOutcome> {
  if (target.chatType !== "private") {
    throw new AppError("AGENT_TELEGRAM_DRAFT_TARGET_INVALID", "Черновик ответа показывается только в личном чате");
  }
  if (!turnId) {
    throw new AppError(
      "AGENT_TELEGRAM_RICH_TURN_ID_INVALID",
      "Не удалось связать потоковый ответ с текущим запросом",
    );
  }
  const response = await callTelegramApi({
    body: { ...richBody(target, { markdown }, true), draft_id: draftId(target, turnId) },
    botToken: requireTelegramBotToken(),
    fetch: telegramRichFetch(TELEGRAM_API_REQUEST_TIMEOUT_MS),
    method: "sendRichMessageDraft",
  });
  const body = response.body as { ok?: unknown; result?: unknown } | null;
  if (response.ok && body?.ok === true && body.result === true) return { ok: true };
  const description = telegramDescription(response);
  const wait = retryAfterSeconds(response);
  return {
    ...(description === null ? {} : { description }),
    ok: false,
    providerStatus: response.status,
    ...(wait === undefined ? {} : { retryAfterSeconds: wait }),
  };
}

const MEDIA_BLOCK_KINDS: ReadonlySet<string> = new Set(["animation", "audio", "document", "photo", "video"]);
const RETURNED_VOICE_NOTE = "voice_note";
const MEDIA_BLOCK_LINE_PATTERN = /^!\[\]\(tg:\/\/(audio|document|photo|video)\?id=([A-Za-z0-9_-]{1,64})(?: "(?:[^"\\\n]|\\.)*")?\)$/gmu;

/**
 * Bot API has no `tg://animation` link: an animation is placed by `tg://video`, while its media entry
 * keeps the type `animation` (live probe of 02.01.2027).
 */
export function richMediaLinkKind(kind: string): string {
  return kind === "animation" ? "video" : kind;
}

/**
 * The `tg://` media blocks of a rich text in order, as the lines the presentation wrote. A line that
 * looks like one inside code is the model's text, shown as code: it is no block.
 */
export function richMediaBlockLines(markdown: string): Array<{ id: string; kind: string; range: { end: number; start: number } }> {
  const code = markdownCodeRanges(readMarkdownTree(markdown));
  return [...markdown.matchAll(MEDIA_BLOCK_LINE_PATTERN)]
    .filter((match) => !code.some((range) => match.index >= range.start && match.index < range.end))
    .map((match) => ({ id: match[2]!, kind: match[1]!, range: { end: match.index + match[0].length, start: match.index } }));
}

/** Telegram's file of one returned media block; a photo's largest size comes last. */
function blockFileId(block: Record<string, unknown>): string | null {
  const file = block.type === "photo" && Array.isArray(block.photo) ? block.photo.at(-1) : block[String(block.type)];
  const fileId = typeof file === "object" && file !== null ? (file as { file_id?: unknown }).file_id : undefined;
  return typeof fileId === "string" && fileId.length > 0 ? fileId : null;
}

/** The returned media blocks in document order, nested ones (a collapsed answer) included. */
function returnedMediaBlocks(value: unknown, found: Array<{ fileId: string | null; kind: string }> = []) {
  if (Array.isArray(value)) {
    for (const item of value) returnedMediaBlocks(item, found);
  } else if (typeof value === "object" && value !== null) {
    const block = value as Record<string, unknown>;
    // An Opus file written as `tg://audio` comes back as a voice note (live probe of 09.11.2026, #480).
    if (block.type === RETURNED_VOICE_NOTE) {
      found.push({ fileId: blockFileId(block), kind: "audio" });
    } else if (typeof block.type === "string" && MEDIA_BLOCK_KINDS.has(block.type)) {
      found.push({ fileId: blockFileId(block), kind: block.type });
    } else {
      for (const nested of Object.values(block)) returnedMediaBlocks(nested, found);
    }
  }
  return found;
}

/**
 * Telegram answers with the message's blocks in the order of the text, so the n-th media block is
 * the n-th `tg://` block written. A mismatch leaves the message without known files: the delivery
 * stands, only a later edit of the message cannot name its files again.
 */
export function sentRichMediaOf(
  markdown: string,
  media: readonly TelegramRichMediaUpload[],
  response: TelegramApiResponse,
): readonly SentRichMedia[] | undefined {
  const uploaded = new Map(media.map((upload) => [upload.id, upload]));
  const written = richMediaBlockLines(markdown).filter((block) => {
    const upload = uploaded.get(block.id);
    return upload !== undefined && richMediaLinkKind(upload.kind) === block.kind;
  });
  const returned = returnedMediaBlocks((response.body as { result?: { rich_message?: unknown } }).result?.rich_message);
  const sent = new Map<string, SentRichMedia>();
  const matches = written.length === returned.length && written.every((line, index) => {
    const block = returned[index]!;
    if (richMediaLinkKind(block.kind) !== line.kind || block.fileId === null) return false;
    if (!sent.has(line.id)) sent.set(line.id, { fileId: block.fileId, id: line.id, kind: block.kind as SentRichMedia["kind"] });
    return true;
  });
  if (matches && sent.size === uploaded.size) return [...sent.values()];
  console.error(JSON.stringify({
    code: "AGENT_TELEGRAM_RICH_MEDIA_RECEIPT_MISMATCH",
    returned: returned.length,
    written: written.length,
  }));
  return undefined;
}

function richMessageOf(markdown: string, media: readonly TelegramRichMediaUpload[]): TelegramApiBody {
  return media.length === 0
    ? { markdown }
    : { markdown, media: media.map((upload) => ({ id: upload.id, media: { media: `attach://${upload.id}`, type: upload.kind } })) };
}

/**
 * One rich message as Telegram takes it: a JSON body without files, multipart with them. `fields`
 * are the message's other parameters (chat, topic, reply).
 */
export function telegramRichMessageRequest(
  fields: TelegramApiBody,
  markdown: string,
  media: readonly TelegramRichMediaUpload[],
): { readonly body: TelegramApiBody } | { readonly form: FormData } {
  const body = { ...fields, rich_message: richMessageOf(markdown, media) };
  return media.length === 0 ? { body } : { form: multipartBody(body, media) };
}

/** The JSON fields of a rich message as multipart text fields, with each file as its own part. */
function multipartBody(body: TelegramApiBody, media: readonly TelegramRichMediaUpload[]): FormData {
  const form = new FormData();
  for (const [field, value] of Object.entries(body)) {
    form.set(field, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  for (const upload of media) {
    form.set(upload.id, new Blob([Buffer.from(upload.bytes)], { type: upload.mediaType }), upload.fileName);
  }
  return form;
}

export async function postTelegramRichMessage(
  markdown: string,
  target: TelegramRichTarget,
  state?: TelegramRichAnchorState,
  replyParameters?: TelegramReplyParameters,
): Promise<SentTelegramMessage[]> {
  const chunks = formatTelegramRichMessages(markdown);
  const sentMessages: SentTelegramMessage[] = [];
  for (const [index, chunk] of chunks.entries()) {
    const sent = await postTelegramRichMessageChunk(
      chunk,
      target,
      state,
      index === 0 ? replyParameters : undefined,
    );
    sentMessages.push(sent);
  }
  return sentMessages;
}

export async function postTelegramRichMessageChunk(
  markdown: string,
  target: TelegramRichTarget,
  state?: TelegramRichAnchorState,
  replyParameters?: TelegramReplyParameters,
  media: readonly TelegramRichMediaUpload[] = [],
): Promise<SentTelegramMessage> {
  const response = await requestTelegramRichApi(
    telegramRichMessageRequest(richTargetFields(target, false, replyParameters), markdown, media),
  );
  const sent = requireSentMessage(response);

  // `telegram.post` anchors a group conversation (`runtime/telegram/handle.ts`); raw rich delivery
  // mirrors that contract.
  if (state) {
    if (state.chatType === null) state.chatType = sent.chatType;
    if (sent.chatType === "group" || sent.chatType === "supergroup") {
      state.conversationId = sent.messageId;
    }
  }
  if (media.length === 0) return sent;
  const sentMedia = sentRichMediaOf(markdown, media, response);
  return sentMedia === undefined ? sent : { ...sent, media: sentMedia };
}
