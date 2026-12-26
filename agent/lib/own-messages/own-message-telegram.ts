/**
 * Telegram calls that change a message the bot sent (#641).
 *
 * Exports:
 * - `OwnMessageChunk`: one message as the answer layout produced it.
 * - `ownMessageTelegram`: `edit` rewrites one message, `delete` removes the messages of one record.
 *
 * Key constructs:
 * - A refusal names what the caller can tell a person: the message is gone, holds no text to edit, or
 *   is older than the 48 hours Telegram lets a bot delete.
 * - An edit that changes nothing and a deletion of what is already gone are what was asked for.
 * - After a lost connection, a rate limit or a server error the outcome is unknown.
 */
import { TELEGRAM_API_REQUEST_TIMEOUT_MS, TELEGRAM_RICH_MEDIA_UPLOAD_TIMEOUT_MS } from "../../config.js";
import type { JsonObject } from "../../runtime/json.js";
import { callTelegramApi, resolveTelegramBotToken, type TelegramApiResponse } from "../../runtime/telegram/api.js";
import { linkPreviewOptions } from "../../runtime/telegram/link-preview.js";
import { AppError } from "../app-error.js";
import {
  sentRichMediaOf,
  telegramRichMessageRequest,
  type SentRichMedia,
  type TelegramRichMediaUpload,
} from "../telegram-rich-messages.js";

export interface OwnMessageChunk {
  readonly format: "plain" | "rich";
  readonly media: readonly TelegramRichMediaUpload[];
  readonly text: string;
}

const BAD_REQUEST_STATUS = 400;
const NOT_MODIFIED = "message is not modified";
const ALREADY_DELETED = "message to delete not found";
const REFUSALS: ReadonlyArray<{ readonly code: string; readonly message: string; readonly reason: string }> = [
  { code: "AGENT_OWN_MESSAGE_GONE", message: "Этого сообщения в чате больше нет", reason: "message to edit not found" },
  { code: "AGENT_OWN_MESSAGE_NOT_TEXT", message: "В этом сообщении нет текста, который можно изменить", reason: "there is no text in the message" },
  { code: "AGENT_OWN_MESSAGE_NOT_TEXT", message: "Telegram не даёт менять это сообщение", reason: "message can't be edited" },
  { code: "AGENT_OWN_MESSAGE_TOO_OLD", message: "Telegram не даёт удалить это сообщение: ему больше 48 часов", reason: "message can't be deleted" },
];

function descriptionOf(response: TelegramApiResponse): string {
  const body = response.body as { description?: unknown } | null;
  return typeof body === "object" && body !== null && typeof body.description === "string" ? body.description : "";
}

async function call(
  method: "deleteMessage" | "editMessageText",
  payload: { readonly body: JsonObject } | { readonly form: FormData },
  done: string,
): Promise<TelegramApiResponse | null> {
  // A missing token is a configuration failure, not a change that may have happened.
  const botToken = await resolveTelegramBotToken(process.env.TELEGRAM_BOT_TOKEN);
  let response: TelegramApiResponse;
  try {
    response = await callTelegramApi({
      ...payload,
      botToken,
      fetch: (request, init) => fetch(request, {
        ...init, signal: AbortSignal.timeout("form" in payload ? TELEGRAM_RICH_MEDIA_UPLOAD_TIMEOUT_MS : TELEGRAM_API_REQUEST_TIMEOUT_MS),
      }),
      method,
    });
  } catch (error) {
    // The writable check of a disconnected group is a refusal of our own, made before any request.
    if (error instanceof AppError) throw error;
    console.error(JSON.stringify({ code: "AGENT_OWN_MESSAGE_UNCONFIRMED", errorName: error instanceof Error ? error.name : "UnknownError", method }));
    throw new AppError("AGENT_OWN_MESSAGE_UNCONFIRMED", "Telegram не подтвердил изменение сообщения", { cause: error });
  }
  if (response.ok) return response;
  const description = descriptionOf(response);
  if (response.status !== BAD_REQUEST_STATUS) {
    console.error(JSON.stringify({ code: "AGENT_OWN_MESSAGE_UNCONFIRMED", description, method, providerStatus: response.status }));
    throw new AppError("AGENT_OWN_MESSAGE_UNCONFIRMED", "Telegram не подтвердил изменение сообщения", { details: { providerStatus: response.status } });
  }
  if (description.includes(done)) return null;
  const known = REFUSALS.find(({ reason }) => description.includes(reason));
  const code = known?.code ?? "AGENT_OWN_MESSAGE_REFUSED";
  console.error(JSON.stringify({ code, description, method, providerStatus: response.status }));
  throw new AppError(code, known?.message ?? "Telegram не принял изменение сообщения", { details: { providerStatus: response.status } });
}

export const ownMessageTelegram = {
  async edit(input: { readonly chatId: string; readonly chunk: OwnMessageChunk; readonly messageId: string }): Promise<{
    /** The files the message shows; null when Telegram said nothing about them. */
    media: readonly SentRichMedia[] | null;
  }> {
    const { chunk } = input;
    const target = { chat_id: input.chatId, message_id: Number(input.messageId) };
    const payload = chunk.format === "rich"
      ? telegramRichMessageRequest(target, chunk.text, chunk.media)
      : { body: { ...target, ...linkPreviewOptions(chunk.text), text: chunk.text } };
    const response = await call("editMessageText", payload, NOT_MODIFIED);
    if (chunk.media.length === 0) return { media: [] };
    return { media: response === null ? null : sentRichMediaOf(chunk.text, chunk.media, response) ?? null };
  },

  /** `removed` counts the messages that were still there: a person may have deleted them first. */
  async delete(input: { readonly chatId: string; readonly messageIds: readonly string[] }): Promise<{ removed: number }> {
    let removed = 0;
    for (const messageId of input.messageIds) {
      const response = await call("deleteMessage", { body: { chat_id: input.chatId, message_id: Number(messageId) } }, ALREADY_DELETED);
      if (response !== null) removed += 1;
    }
    return { removed };
  },
};
