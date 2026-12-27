/**
 * The Bot API calls that manage topics of private chats (#644).
 *
 * Exports:
 * - `PrivateTopicTelegram`, `createPrivateTopicTelegram`: the calls over an injectable transport.
 * - `privateTopicTelegram`: the production ones.
 * - `privateTopicLink`: the address of a topic; it opens only for the person whose chat it is (Bot API 10.4).
 *
 * `setMySettings` (Bot API 10.5) switches topics for the whole bot. People never get the right to create them: a topic is
 * made at a request to the agent (the owner's decision of 27.12.2026).
 */
import { z } from "zod";

import type { JsonObject } from "../../runtime/json.js";
import { callTelegramApi, type TelegramApiResponse } from "../../runtime/telegram/api.js";
import { AppError } from "../app-error.js";

const TOPIC_GONE_PATTERN = /TOPIC_ID_INVALID|message thread not found|the chat is not a forum/iu;
const refusalSchema = z.object({ description: z.string() });
const createdSchema = z.object({ ok: z.literal(true), result: z.object({ message_thread_id: z.number().int().positive() }) });

type Call = (method: string, body: JsonObject) => Promise<TelegramApiResponse>;

export interface PrivateTopicTelegram {
  createTopic(telegramChatId: string, title: string): Promise<string>;
  /** False when the topic was not there any more. */
  deleteTopic(telegramChatId: string, messageThreadId: string): Promise<boolean>;
  renameTopic(telegramChatId: string, messageThreadId: string, title: string): Promise<void>;
  switchTopics(enabled: boolean): Promise<void>;
}

function description(response: TelegramApiResponse): string {
  const parsed = refusalSchema.safeParse(response.body);
  return parsed.success ? parsed.data.description : "";
}

export function createPrivateTopicTelegram(call: Call): PrivateTopicTelegram {
  const checked = async (method: string, body: JsonObject, whatFailed: string): Promise<TelegramApiResponse> => {
    let response: TelegramApiResponse;
    try {
      response = await call(method, body);
    } catch (cause) {
      throw new AppError("AGENT_CHAT_TOPICS_PROVIDER_FAILED", `Telegram не ответил: ${whatFailed}. Посмотрите, что получилось, прежде чем повторять`, { cause });
    }
    if (response.ok) return response;
    console.error(JSON.stringify({ code: "AGENT_CHAT_TOPICS_PROVIDER_FAILED", description: description(response), method, providerStatus: response.status }));
    throw new AppError("AGENT_CHAT_TOPICS_PROVIDER_FAILED", `Telegram отказал: ${whatFailed}`, { details: { description: description(response), providerStatus: response.status } });
  };
  return {
    async createTopic(telegramChatId, title) {
      const response = await checked("createForumTopic", { chat_id: telegramChatId, name: title }, "тему создать не удалось");
      const parsed = createdSchema.safeParse(response.body);
      if (!parsed.success) throw new AppError("AGENT_CHAT_TOPICS_PROVIDER_FAILED", "Telegram не назвал номер созданной темы");
      return String(parsed.data.result.message_thread_id);
    },
    async deleteTopic(telegramChatId, messageThreadId) {
      try {
        await checked("deleteForumTopic", { chat_id: telegramChatId, message_thread_id: Number(messageThreadId) }, "тему удалить не удалось");
        return true;
      } catch (error) {
        if (error instanceof AppError && TOPIC_GONE_PATTERN.test(String(error.details?.description ?? ""))) return false;
        throw error;
      }
    },
    async renameTopic(telegramChatId, messageThreadId, title) {
      await checked("editForumTopic", { chat_id: telegramChatId, message_thread_id: Number(messageThreadId), name: title }, "тему переименовать не удалось");
    },
    async switchTopics(enabled) {
      await checked("setMySettings", { allows_users_to_create_topics: false, has_topics_enabled: enabled }, enabled ? "темы включить не удалось" : "темы выключить не удалось");
    },
  };
}

export const privateTopicTelegram = createPrivateTopicTelegram(async (method, body) =>
  await callTelegramApi({ body, botToken: process.env.TELEGRAM_BOT_TOKEN, method }));

export function privateTopicLink(messageThreadId: string): string {
  const username = process.env.TELEGRAM_BOT_USERNAME;
  if (!username) throw new AppError("AGENT_TELEGRAM_CONFIG_MISSING", "Не задано имя Telegram-бота");
  return `https://t.me/${username}/${messageThreadId}`;
}
