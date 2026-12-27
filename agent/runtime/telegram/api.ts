/**
 * Minimal Telegram Bot API client: JSON calls, messages, chat actions, callbacks, files.
 *
 * Exports:
 * - `callTelegramApi` and the typed helpers built on it.
 * - `telegramContinuationToken`: the conversation address `chatId:thread:conversation`. The format
 *   is stored in the database and in session history, so it never changes.
 * - `splitTelegramMessageText`: chunks within Telegram's 4096-character cap.
 * - `registerTelegramGroupSendGate`, `requireTelegramGroupWritable`: the application's check before any
 *   write to a group chat.
 * - `isLostPrivateTopic`, `logLostPrivateTopic`: the refusal of a private chat's topic that is not there now.
 *
 * The bot token is passed in; there is no environment fallback.
 * The core knows nothing of groups the application stopped working for. The application registers one
 * check at startup; every call that writes to a group chat (a negative chat id; reads `get*` are never
 * written) asks it first, and a closed group gets nothing, whichever path forgot its own check (#465).
 * A private chat's topic may be gone when a message is sent: topics were switched off or the topic was deleted (#644).
 * Telegram then refuses the call, so nothing was sent, and the same call goes once to the common chat: an answer or a
 * scenario's digest must not be lost with the tab it was meant for.
 * Contains code adapted from eve 0.40.0 (Apache-2.0); see THIRD_PARTY_NOTICES.md.
 */
import { isObject, parseJsonObject, type JsonObject } from "../json.js";
import { parseTelegramChatType, type TelegramChatType } from "./inbound.js";
import { linkPreviewOptions } from "./link-preview.js";

/** Telegram bot token, materialized directly or from an async secret provider. */
export type TelegramBotToken = string | (() => string | Promise<string>);

/** Fetch implementation override for tests or non-standard runtimes. */
export type TelegramFetch = typeof fetch;

/** Credentials for the native Telegram channel. */
export interface TelegramCredentials {
  readonly botToken?: TelegramBotToken;
}

/**
 * Common options for the Telegram API helpers. `apiBaseUrl` defaults to
 * `https://api.telegram.org`; `fileBaseUrl` falls back to `apiBaseUrl` for file
 * downloads. `fetch` overrides the global fetch; `credentials` carries the bot token.
 */
export interface TelegramApiOptions {
  readonly apiBaseUrl?: string;
  readonly credentials?: TelegramCredentials;
  readonly fetch?: TelegramFetch;
  readonly fileBaseUrl?: string;
}

/**
 * Decoded result of a Telegram JSON API call: `body` is the parsed response
 * (JSON object, string, or null); `ok` and `status` mirror the HTTP response.
 */
export interface TelegramApiResponse {
  readonly body: unknown;
  readonly ok: boolean;
  readonly status: number;
}

/** Minimal Telegram message object returned by channel write operations. */
export interface TelegramMessageResult {
  /** Telegram message id, or `""` when Telegram returned no message id. */
  readonly id: string;
  /** Telegram chat id associated with the message, when Telegram returned one. */
  readonly chatId?: string;
  /** Recognized Telegram chat type associated with the message, when returned. */
  readonly chatType?: TelegramChatType;
  /** Telegram's raw JSON response. */
  readonly raw: unknown;
}

/**
 * Body for Telegram's `sendMessage`. Only `text` is required; the remaining
 * snake_case fields are forwarded to Telegram unchanged.
 */
export interface TelegramMessageBody {
  readonly disable_notification?: boolean;
  readonly link_preview_options?: Readonly<Record<string, unknown>>;
  readonly message_thread_id?: number;
  readonly protect_content?: boolean;
  readonly reply_markup?: Readonly<Record<string, unknown>>;
  readonly reply_parameters?: Readonly<Record<string, unknown>>;
  readonly text: string;
}

/** Telegram's documented text-message cap. */
export const TELEGRAM_MESSAGE_TEXT_MAX_LENGTH = 4096;

/**
 * Builds the channel-local continuation token.
 *
 * Private chats use only `chatId`; group and forum-topic sessions add
 * `messageThreadId` and `conversationId` so multiple bot conversations in the
 * same chat do not collapse into one session.
 */
export function telegramContinuationToken(input: {
  readonly chatId: number | string;
  readonly conversationId?: number | string;
  readonly messageThreadId?: number;
}): string {
  const thread = input.messageThreadId === undefined ? "" : String(input.messageThreadId);
  const conversation = input.conversationId === undefined ? "" : String(input.conversationId);
  return `${String(input.chatId)}:${thread}:${conversation}`;
}

/** The configured bot token; the application passes it explicitly, there is no environment fallback. */
export async function resolveTelegramBotToken(token?: TelegramBotToken): Promise<string> {
  const source = typeof token === "function" ? await token() : token;
  if (!source) throw new Error("AGENT_TELEGRAM_BOT_TOKEN_MISSING: the Telegram bot token is not configured");
  return source;
}

/** Answers whether the application may write to this group chat now. */
export type TelegramGroupSendGate = (chatId: string) => Promise<boolean>;

// Set once by the application at startup; tests and scripts that never register one write freely.
let groupSendGate: TelegramGroupSendGate | null = null;

export function registerTelegramGroupSendGate(gate: TelegramGroupSendGate | null): void {
  groupSendGate = gate;
}

const GROUP_CHAT_ID_PATTERN = /^-\d+$/u;

/**
 * Asks the registered gate before a write to a group chat. `callTelegramApi` calls it itself; a path
 * that posts to the Bot API with its own fetch calls it before sending.
 */
export async function requireTelegramGroupWritable(method: string, chatIdValue: unknown): Promise<void> {
  if (groupSendGate === null || method.startsWith("get")) return;
  const chatId = typeof chatIdValue === "number" ? String(chatIdValue) : typeof chatIdValue === "string" ? chatIdValue : null;
  if (chatId === null || !GROUP_CHAT_ID_PATTERN.test(chatId) || await groupSendGate(chatId)) return;
  // Reaching here means a path did not check the group itself: the expected ones stop earlier, quietly.
  console.error(JSON.stringify({ chatId, code: "AGENT_GROUP_DISCONNECTED_SEND_BLOCKED", method }));
  throw new Error(`AGENT_GROUP_DISCONNECTED_SEND_BLOCKED: ${method} to a disconnected group was not sent`);
}

const BAD_REQUEST_STATUS = 400;
const PRIVATE_CHAT_ID_PATTERN = /^[1-9]\d*$/u;
const LOST_TOPIC_PATTERN = /message thread not found/iu;

/** Whether Telegram refused a message only because the topic of this private chat is not there now. */
export function isLostPrivateTopic(chatId: unknown, threadId: unknown, refusal: { readonly description: unknown; readonly status: number }): boolean {
  return threadId !== undefined && threadId !== null && PRIVATE_CHAT_ID_PATTERN.test(String(chatId)) &&
    refusal.status === BAD_REQUEST_STATUS && typeof refusal.description === "string" && LOST_TOPIC_PATTERN.test(refusal.description);
}

export function logLostPrivateTopic(method: string): void {
  console.warn(JSON.stringify({ code: "AGENT_PRIVATE_TOPIC_UNAVAILABLE", method }));
}

function withoutTopic(input: { readonly body?: JsonObject; readonly form?: FormData }): { readonly body?: JsonObject; readonly form?: FormData } {
  if (input.form !== undefined) {
    input.form.delete("message_thread_id");
    return { form: input.form };
  }
  const { message_thread_id: _lost, ...body } = input.body ?? {};
  return { body };
}

/** Low-level Telegram API call: a JSON body, or multipart fields when it uploads files. */
export async function callTelegramApi(input: {
  readonly apiBaseUrl?: string;
  readonly body?: JsonObject;
  readonly botToken?: TelegramBotToken;
  readonly fetch?: TelegramFetch;
  /** Multipart fields with the uploaded files, in place of `body`; fetch sets its own boundary. */
  readonly form?: FormData;
  readonly method: string;
}): Promise<TelegramApiResponse> {
  if (input.body !== undefined && input.form !== undefined) {
    throw new Error("AGENT_TELEGRAM_API_BODY_AMBIGUOUS: a Telegram call takes a JSON body or a form, not both");
  }
  await requireTelegramGroupWritable(input.method, input.body !== undefined ? input.body.chat_id : input.form?.get("chat_id"));
  const apiFetch = input.fetch ?? fetch;
  const token = await resolveTelegramBotToken(input.botToken);
  const init: RequestInit = input.form === undefined
    ? { headers: { "content-type": "application/json; charset=utf-8" }, method: "POST" }
    : { body: input.form, method: "POST" };
  if (input.body !== undefined) {
    init.body = JSON.stringify(parseJsonObject(input.body));
  }

  const response = await apiFetch(
    `${input.apiBaseUrl ?? "https://api.telegram.org"}/bot${token}/${encodeURIComponent(
      input.method,
    )}`,
    init,
  );
  const answer = { body: await parseResponseBody(response), ok: response.ok, status: response.status };
  const description = isObject(answer.body) ? answer.body.description : undefined;
  const sentTo = input.form === undefined ? [input.body?.chat_id, input.body?.message_thread_id] : [input.form.get("chat_id"), input.form.get("message_thread_id")];
  // Managing topics is about the topic itself: without its number the call would mean another thing.
  if (input.method.endsWith("ForumTopic") || !isLostPrivateTopic(sentTo[0], sentTo[1], { description, status: answer.status })) return answer;
  logLostPrivateTopic(input.method);
  const { body: _body, form: _form, ...call } = input;
  return await callTelegramApi({ ...call, ...withoutTopic(input) });
}

/** Sends a text message through Telegram's `sendMessage` method. */
export async function sendTelegramMessage(
  input: TelegramApiOptions & {
    readonly body: TelegramMessageBody;
    readonly chatId: number | string;
  },
): Promise<TelegramMessageResult> {
  const response = await callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: normalizeTelegramMessageBody(input.body, input.chatId),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "sendMessage",
  });
  if (!response.ok) {
    throw new Error(`Telegram sendMessage failed with HTTP ${response.status}.`);
  }
  return toTelegramMessageResult(response.body);
}

/**
 * Sends a Telegram chat action (e.g. `typing`) for the given chat. Pass
 * `messageThreadId` to scope the indicator to a forum topic.
 */
export async function sendTelegramChatAction(
  input: TelegramApiOptions & {
    readonly action: string;
    readonly chatId: number | string;
    readonly messageThreadId?: number;
  },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: parseJsonObject({
      action: input.action,
      chat_id: input.chatId,
      message_thread_id: input.messageThreadId,
    }),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "sendChatAction",
  });
}

/** Answers a Telegram callback query so the user's client clears the spinner. */
export async function answerTelegramCallbackQuery(
  input: TelegramApiOptions & {
    readonly callbackQueryId: string;
    readonly showAlert?: boolean;
    readonly text?: string;
  },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: parseJsonObject({
      callback_query_id: input.callbackQueryId,
      show_alert: input.showAlert,
      text: input.text,
    }),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "answerCallbackQuery",
  });
}

/** Edits only the reply markup for one Telegram message. */
export async function editTelegramMessageReplyMarkup(
  input: TelegramApiOptions & {
    readonly chatId: number | string;
    readonly messageId: number | string;
    readonly replyMarkup?: Readonly<Record<string, unknown>>;
  },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: parseJsonObject({
      chat_id: input.chatId,
      message_id: Number(input.messageId),
      reply_markup: input.replyMarkup,
    }),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "editMessageReplyMarkup",
  });
}

/** Resolves Telegram file metadata through `getFile`. */
export async function getTelegramFile(
  input: TelegramApiOptions & {
    readonly fileId: string;
  },
): Promise<{ readonly filePath: string; readonly raw: unknown }> {
  const response = await callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: { file_id: input.fileId },
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "getFile",
  });
  if (!response.ok) {
    throw new Error(`Telegram getFile failed with HTTP ${response.status}.`);
  }
  const body = isObject(response.body) ? response.body : {};
  const result = isObject(body.result) ? body.result : {};
  if (typeof result.file_path !== "string" || result.file_path.length === 0) {
    throw new Error("Telegram getFile response did not include result.file_path.");
  }
  return { filePath: result.file_path, raw: response.body };
}

/** Downloads file bytes from Telegram's file endpoint. */
export async function downloadTelegramFile(
  input: TelegramApiOptions & {
    readonly filePath: string;
  },
): Promise<Response> {
  const apiFetch = input.fetch ?? fetch;
  const token = await resolveTelegramBotToken(input.credentials?.botToken);
  return apiFetch(
    `${input.fileBaseUrl ?? input.apiBaseUrl ?? "https://api.telegram.org"}/file/bot${token}/${
      input.filePath
    }`,
  );
}

/** Splits text into chunks Telegram will accept as individual sendMessage calls. */
export function splitTelegramMessageText(text: string): readonly string[] {
  if (text.length <= TELEGRAM_MESSAGE_TEXT_MAX_LENGTH) return [text];

  const chunks: string[] = [];
  let rest = text;
  while (rest.length > TELEGRAM_MESSAGE_TEXT_MAX_LENGTH) {
    let cut = rest.lastIndexOf("\n", TELEGRAM_MESSAGE_TEXT_MAX_LENGTH);
    if (cut <= 0) {
      cut = rest.lastIndexOf(" ", TELEGRAM_MESSAGE_TEXT_MAX_LENGTH);
    }
    if (cut <= 0) cut = TELEGRAM_MESSAGE_TEXT_MAX_LENGTH;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  chunks.push(rest);
  return chunks;
}

function normalizeTelegramMessageBody(
  body: TelegramMessageBody,
  chatId: number | string,
): JsonObject {
  return parseJsonObject({
    ...linkPreviewOptions(body.text),
    ...body,
    chat_id: chatId,
  });
}

function toTelegramMessageResult(body: unknown): TelegramMessageResult {
  const raw = isObject(body) ? body : {};
  const result = isObject(raw.result) ? raw.result : {};
  const chat = isObject(result.chat) ? result.chat : {};
  return {
    chatId:
      typeof chat.id === "number" || typeof chat.id === "string" ? String(chat.id) : undefined,
    chatType: parseTelegramChatType(chat.type) ?? undefined,
    id:
      typeof result.message_id === "number" || typeof result.message_id === "string"
        ? String(result.message_id)
        : "",
    raw: body,
  };
}

async function parseResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
