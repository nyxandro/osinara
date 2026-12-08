/**
 * The webhook the core took out of a private message, before the queue (#597).
 *
 * Exports:
 * - `createBitrix24Capture`: `take` over injected registration and delivery, for tests.
 * - `bitrix24Capture`: the same over the connector's registration and the core's notices.
 *
 * Only the family's owner connects Bitrix24; anyone else is told so and nothing is kept. The owner hears the
 * outcome in a notice recorded in the chat's history, so the next turn knows Bitrix24 is connected and can link a
 * group at once. The notice never repeats the address, and never claims the message was deleted: the core
 * reports a failed deletion itself.
 */
import { randomUUID } from "node:crypto";

import type { ConnectorCaller } from "../host/caller.js";
import { type ConnectorNotice, deliverNotice } from "../host/chats.js";
import { AGENT_DISPLAY_NAME } from "../host/identity.js";
import { connectorLog } from "../host/log.js";
import type { AppError } from "../host/tools.js";
import { type Bitrix24Outcome, bitrix24Registration } from "./bitrix24-registration.js";
import { parseWebhook } from "./bitrix24-webhook.js";
import { BITRIX24_DECLARATION } from "./connector.js";

const CHATS_NAMED = 20;
const OWNER_ONLY = "AGENT_BITRIX24_OWNER_ONLY";

const log = connectorLog(BITRIX24_DECLARATION.name);

interface CaptureDependencies {
  accept(input: { createdBy: string; familyId: string; messageKey: string; webhook: { host: string; token: string; userId: number } }): Promise<Bitrix24Outcome>;
  deliver(notice: ConnectorNotice): Promise<unknown>;
  now(): Date;
}

/** The person's words of an error: its text without the code in front, then the code for support. */
export function errorText(error: AppError): string {
  const prefix = `${error.code}: `;
  const text = error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
  return `${text} Код: ${error.code}`;
}

function chatList(titles: readonly string[]): string {
  const named = titles.slice(0, CHATS_NAMED).map((title) => `«${title}»`).join(", ");
  return titles.length > CHATS_NAMED ? `${named} и ещё ${titles.length - CHATS_NAMED}` : named;
}

export function outcomeText(outcome: Exclude<Bitrix24Outcome, { kind: "repeat" }>): string {
  const bot = `бот «${AGENT_DISPLAY_NAME}»`;
  if (outcome.kind === "refused") return `Битрикс24 не подключён. ${errorText(outcome.error)}`;
  if (outcome.kind === "unchecked") {
    return `Портал не ответил на проверку нового вебхука — ничего не изменено: ${bot} на портале ${outcome.activePortal} `
      + `работает как прежде. Пришлите вебхук ещё раз чуть позже. ${errorText(outcome.error)}`;
  }
  if (outcome.kind === "pending") {
    return `Вебхук Битрикс24 сохранён, но портал ${outcome.portal} не ответил — ${bot} ещё не создан. `
      + `Попросите подключить Битрикс24 чуть позже: регистрация повторится без нового вебхука. ${errorText(outcome.error)}`;
  }
  if (outcome.chatsToReAdd.length > 0) {
    return `Вебхук Битрикс24 обновлён, но Битрикс создал ${bot} заново. Добавьте его снова в чаты: `
      + `${chatList(outcome.chatsToReAdd)}. Связи групп сохранены и заработают, когда бот вернётся в чат.`;
  }
  if (outcome.renewed) return `Вебхук Битрикс24 обновлён: ${bot} на портале ${outcome.portal} работает как прежде, связи групп сохранены.`;
  const replaced = outcome.replacedPortal === null ? "" : `Подключение к ${outcome.replacedPortal} заменено вместе со связями групп. `;
  return `${replaced}Битрикс24 подключён: ${bot} создан на портале ${outcome.portal}. `
    + "Добавьте его в нужные чаты Битрикса и скажите, какую Telegram-группу с каким чатом связать.";
}

export function createBitrix24Capture(dependencies: CaptureDependencies) {
  const notify = async (caller: ConnectorCaller & { userId: string }, chatId: string, text: string): Promise<void> => {
    await dependencies.deliver({
      connector: BITRIX24_DECLARATION.name,
      familyId: caller.familyId,
      kind: "bitrix24_connection",
      now: dependencies.now(),
      recipients: [{ addresseeTelegramUserId: chatId, chatId, chatType: "private", groupId: null, ownerUserId: caller.userId }],
      scope: "personal",
      sourceId: randomUUID(),
      text,
      title: BITRIX24_DECLARATION.title,
    });
  };

  return {
    async take(message: { readonly chatId: string; readonly messageId: string; readonly text: string }, caller: ConnectorCaller): Promise<void> {
      const webhook = parseWebhook(message.text);
      // The core matched the declaration's pattern, which the parser uses: a miss is a defect.
      if (webhook === null) throw new Error("AGENT_BITRIX24_CAPTURE_UNMATCHED: the captured message holds no webhook address");
      const { userId } = caller;
      // The core takes secrets only from people with an account.
      if (userId === undefined) throw new Error("AGENT_BITRIX24_CAPTURE_CALLER_INVALID: a private chat's caller has no account");
      const person = { ...caller, userId };
      const aside = webhook.aloneInMessage ? "" : " Текст, который был в сообщении рядом с адресом, агент не видел — пришлите его отдельно.";
      if (caller.role !== "owner" || caller.zone !== "private") {
        log.warn(OWNER_ONLY, { role: caller.role });
        const refusal = `Подключить Битрикс24 может только владелец — адрес вебхука агенту не передан. Код: ${OWNER_ONLY}`;
        await notify(person, message.chatId, `${refusal}${aside}`);
        return;
      }
      const outcome = await dependencies.accept({
        createdBy: userId,
        familyId: caller.familyId,
        messageKey: `${message.chatId}:${message.messageId}`,
        webhook: { host: webhook.host, token: webhook.token, userId: webhook.userId },
      });
      if (outcome.kind === "repeat") return;
      await notify(person, message.chatId, `${outcomeText(outcome)}${aside}`);
    },
  };
}

export const bitrix24Capture = createBitrix24Capture({
  accept: (input) => bitrix24Registration.accept(input),
  deliver: (notice) => deliverNotice(notice),
  now: () => new Date(),
});
