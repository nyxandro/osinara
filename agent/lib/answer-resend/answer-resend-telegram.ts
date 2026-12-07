/**
 * The Bot API calls of resend offers (#589): the notice, the press's pop-up and the notice's edits.
 *
 * Exports:
 * - `ANSWER_RESEND_CALLBACK_PREFIX`, `ANSWER_RESEND_NOTICE_TEXT`, `ANSWER_RESEND_BUTTON_TEXT`.
 * - `answerResendBotToken`: the bot's token, required.
 * - `callAnswerResendApi`: one Bot API call bounded by the ordinary request timeout.
 * - `answerResendTelegram`: the press's pop-up, the button's removal, the notice's refusal line.
 */
import type { JsonObject } from "../../runtime/json.js";
import {
  answerTelegramCallbackQuery,
  callTelegramApi,
  editTelegramMessageReplyMarkup,
  type TelegramApiResponse,
} from "../../runtime/telegram/api.js";

import { TELEGRAM_API_REQUEST_TIMEOUT_MS } from "../../config.js";
import { AppError } from "../app-error.js";
import type { AnswerResendTelegram } from "./answer-resend-callback.js";

export const ANSWER_RESEND_CALLBACK_PREFIX = "rs:";
// The owner's words (07.12.2026).
export const ANSWER_RESEND_NOTICE_TEXT = "Связь с Telegram оборвалась при отправке ответа";
export const ANSWER_RESEND_BUTTON_TEXT = "Отправить ещё раз";
const REFUSED_LINE = "Повторно отправить не получилось: Telegram не принял ответ. Код: AGENT_ANSWER_RESEND_REFUSED";

export function answerResendBotToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new AppError("AGENT_ANSWER_RESEND_CONFIG_MISSING", "Не задан токен Telegram-бота для повторной отправки ответа");
  }
  return token;
}

/** The Bot API call has no timeout of its own; these wait as long as any ordinary request. */
const timedFetch: typeof fetch = (url, init) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(TELEGRAM_API_REQUEST_TIMEOUT_MS) });

export async function callAnswerResendApi(method: string, body: JsonObject): Promise<TelegramApiResponse> {
  return await callTelegramApi({ body, botToken: answerResendBotToken(), fetch: timedFetch, method });
}

function requireOk(response: TelegramApiResponse, method: string): void {
  if (!response.ok) throw new Error(`AGENT_ANSWER_RESEND_UI_REFUSED: ${method} answered HTTP ${response.status}`);
}

export const answerResendTelegram: AnswerResendTelegram = {
  async answer(callbackQueryId, text, alert) {
    requireOk(await answerTelegramCallbackQuery({
      callbackQueryId, credentials: { botToken: answerResendBotToken() }, fetch: timedFetch, showAlert: alert, text,
    }), "answerCallbackQuery");
  },
  async markRefused(chatId, messageId) {
    requireOk(await callAnswerResendApi("editMessageText", {
      chat_id: chatId,
      message_id: Number(messageId),
      reply_markup: { inline_keyboard: [] },
      text: `${ANSWER_RESEND_NOTICE_TEXT}\n\n${REFUSED_LINE}`,
    }), "editMessageText");
  },
  async removeButton(chatId, messageId) {
    requireOk(await editTelegramMessageReplyMarkup({
      chatId, credentials: { botToken: answerResendBotToken() }, fetch: timedFetch, messageId, replyMarkup: { inline_keyboard: [] },
    }), "editMessageReplyMarkup");
  },
};
