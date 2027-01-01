/**
 * A connector's messages to people: sent by the core, recorded in the chat's history (#596).
 *
 * Exports:
 * - `NoticeRecipient`, `ConnectorNotice`, `ConnectorNoticeDependencies`.
 * - `createConnectorNotices`: delivery over given dependencies, for tests.
 * - `connectorNotices`: the same over Telegram and PostgreSQL.
 * - `noticeRecipients`: who hears about a workspace — its owner in the private chat for a personal one,
 *   every family group for a family one, each with the person who may press its button.
 * - `noticeTexts`: what was already said about one source.
 * - `deliverPrivateMessage`: one protected message to a private chat, outside the model's context.
 *
 * Each delivered message is recorded as a proactive delivery, so the model sees it in the chat's history and
 * understands a reply. A button is pressed by its addressee; the press reaches the model as that person's
 * message. Delivery is a boundary: a failed recipient is logged once and not retried — a second attempt
 * might repeat a delivered message — and the others still get theirs.
 */
import { callTelegramApi, sendTelegramMessage } from "../../runtime/telegram/api.js";
import type { JsonObject } from "../../runtime/json.js";

import { TELEGRAM_API_REQUEST_TIMEOUT_MS } from "../../config.js";
import { database } from "../database.js";
import { newReplyButtonToken, type ReplyButtonRows } from "../reply-buttons/reply-button-contract.js";
import { replyButtonMarkup } from "../reply-buttons/reply-button-markup.js";
import { replyButtonRepository } from "../reply-buttons/reply-button-repository.js";
import { telegramRichMessageRequest } from "../telegram-rich-messages.js";
import type { ProactiveDeliverySourceKind } from "./proactive-delivery-context.js";
import { type ProactiveDeliveryInput, proactiveDeliveryRepository } from "./proactive-delivery-repository.js";

const TELEGRAM_BAD_REQUEST_STATUS = 400;

export interface NoticeRecipient {
  readonly addresseeTelegramUserId: string;
  readonly chatId: string;
  /** Unknown for a group the bot has not seen typed yet: a button cannot be offered there. */
  readonly chatType: "group" | "private" | "supergroup" | null;
  readonly groupId: string | null;
  readonly ownerUserId: string | null;
}

export interface ConnectorNotice {
  /** Who writes, for the log: the connector's name, or the part of the core that sends its own words this way. */
  readonly connector: string;
  /** One of the connector's `noticeKinds`, or the core's own; its migration adds the value to `proactive_delivery_source_kind`. */
  readonly kind: ProactiveDeliverySourceKind;
  /** The sender's name in the chat's history. */
  readonly title: string;
  readonly text: string;
  readonly familyId: string;
  readonly scope: "family" | "personal";
  readonly sourceId: string;
  readonly recipients: readonly NoticeRecipient[];
  /** The topic of a family group the words belong to; absent for the group's common chat. */
  readonly messageThreadId?: string | null;
  /** Buttons under the words, one to a row, pressed by the recipient's addressee. */
  readonly buttons?: readonly string[];
  /** The buttons wait for a tap even after the person writes something else (#660). */
  readonly buttonsStay?: boolean;
  readonly now: Date;
}

interface TelegramAnswer {
  body: unknown;
  ok: boolean;
  status: number;
}

export interface ConnectorNoticeDependencies {
  buttons: {
    activate(id: string, messageId: string): Promise<void>;
    discard(id: string): Promise<void>;
    stage(input: {
      addresseeTelegramUserId: string;
      buttons: ReplyButtonRows;
      messageText: string;
      telegramChatId: string;
      telegramChatType: Exclude<NoticeRecipient["chatType"], null>;
    }): Promise<{ id: string; markdown: string }>;
  };
  recordDelivery(delivery: ProactiveDeliveryInput): Promise<void>;
  send(method: "sendMessage" | "sendRichMessage", body: JsonObject): Promise<TelegramAnswer>;
}

function messageIdOf(answer: TelegramAnswer): string | null {
  const result = (answer.body as { result?: { message_id?: unknown } } | null)?.result;
  return typeof result?.message_id === "number" ? String(result.message_id) : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The buttons are presentation of the words: when they cannot be prepared, the words go out without them. */
async function stageButtons(
  dependencies: ConnectorNoticeDependencies,
  notice: ConnectorNotice,
  recipient: NoticeRecipient,
  buttons: readonly string[],
): Promise<{ id: string; markdown: string } | null> {
  if (recipient.chatType === null) {
    console.error(JSON.stringify({ code: "AGENT_CONNECTOR_NOTICE_BUTTON_UNAVAILABLE", connector: notice.connector, groupId: recipient.groupId }));
    return null;
  }
  try {
    return await dependencies.buttons.stage({
      addresseeTelegramUserId: recipient.addresseeTelegramUserId,
      buttons: buttons.map((text) => [notice.buttonsStay === true ? { stay: true, text } : { text }]),
      messageText: notice.text,
      telegramChatId: recipient.chatId,
      telegramChatType: recipient.chatType,
    });
  } catch (error) {
    console.error(JSON.stringify({
      code: "AGENT_CONNECTOR_NOTICE_BUTTON_FAILED", connector: notice.connector, error: errorMessage(error), groupId: recipient.groupId,
    }));
    return null;
  }
}

async function deliverOne(dependencies: ConnectorNoticeDependencies, notice: ConnectorNotice, recipient: NoticeRecipient): Promise<string> {
  const target = {
    chat_id: recipient.chatId,
    ...(notice.messageThreadId == null ? {} : { message_thread_id: Number(notice.messageThreadId) }),
  };
  const plain = async () => await dependencies.send("sendMessage", { ...target, text: notice.text });
  const staged = notice.buttons === undefined ? null : await stageButtons(dependencies, notice, recipient, notice.buttons);
  let answer: TelegramAnswer;
  if (staged === null) {
    answer = await plain();
  } else {
    const rich = telegramRichMessageRequest(target, staged.markdown, []);
    answer = await dependencies.send("sendRichMessage", (rich as { body: JsonObject }).body);
    if (!answer.ok) {
      // A refusal delivered nothing: the prepared button goes away, and words Telegram cannot take with it go alone.
      await dependencies.buttons.discard(staged.id);
      if (answer.status === TELEGRAM_BAD_REQUEST_STATUS) answer = await plain();
    } else {
      const messageId = messageIdOf(answer);
      if (messageId !== null) {
        try {
          await dependencies.buttons.activate(staged.id, messageId);
        } catch (error) {
          // The words are out, and a button that is only staged still accepts its press.
          console.error(JSON.stringify({ code: "AGENT_CONNECTOR_NOTICE_ACTIVATION_FAILED", connector: notice.connector, error: errorMessage(error), messageId }));
        }
      }
    }
  }
  const messageId = answer.ok ? messageIdOf(answer) : null;
  if (messageId === null) throw new Error(`AGENT_CONNECTOR_NOTICE_REJECTED: Telegram status ${answer.status}`);
  return messageId;
}

export function createConnectorNotices(dependencies: ConnectorNoticeDependencies) {
  return {
    /** `delivered` counts what Telegram confirmed, recorded or not. */
    async deliver(notice: ConnectorNotice): Promise<{ delivered: number; failed: number }> {
      let delivered = 0;
      for (const recipient of notice.recipients) {
        try {
          const messageId = await deliverOne(dependencies, notice, recipient);
          // The message is with the person whatever happens to its record.
          delivered += 1;
          await dependencies.recordDelivery({
            content: notice.text,
            deliveredAt: notice.now,
            familyId: notice.familyId,
            groupId: recipient.groupId,
            messageThreadId: notice.messageThreadId ?? null,
            ownerUserId: recipient.ownerUserId,
            scheduledFor: notice.now,
            scope: notice.scope,
            sourceId: notice.sourceId,
            sourceKind: notice.kind,
            telegramChatId: recipient.chatId,
            telegramMessageId: messageId,
            title: notice.title,
          });
        } catch (error) {
          console.error(JSON.stringify({
            code: "AGENT_CONNECTOR_NOTICE_FAILED", connector: notice.connector, error: errorMessage(error),
            groupId: recipient.groupId, kind: notice.kind, sourceId: notice.sourceId,
          }));
        }
      }
      return { delivered, failed: notice.recipients.length - delivered };
    },
  };
}

function botToken(): string {
  const value = process.env.TELEGRAM_BOT_TOKEN;
  if (!value) throw new Error("AGENT_TELEGRAM_CONFIG_MISSING: Не задан токен Telegram для сообщений подключений");
  return value;
}

function fetchWithTimeout(): typeof fetch {
  const signal = AbortSignal.timeout(TELEGRAM_API_REQUEST_TIMEOUT_MS);
  return (request, init) => fetch(request, { ...init, signal });
}

export const connectorNotices = createConnectorNotices({
  buttons: {
    async activate(id, messageId) {
      await replyButtonRepository.activate(id, messageId, []);
    },
    async discard(id) {
      await replyButtonRepository.discard(id);
    },
    async stage(input) {
      const set = await replyButtonRepository.stageForReminder({ ...input, reminderId: null, token: newReplyButtonToken() });
      return { id: set.id, markdown: `${input.messageText}\n\n${replyButtonMarkup(set.buttons, set.token)}` };
    },
  },
  recordDelivery: (delivery) => proactiveDeliveryRepository.record(delivery),
  async send(method, body) {
    return await callTelegramApi({ body, botToken: botToken(), fetch: fetchWithTimeout(), method });
  },
});

/** The words of every notice of this kind delivered about one source, so that a matter is not told of twice. */
export async function noticeTexts(kind: ProactiveDeliverySourceKind, sourceId: string): Promise<string[]> {
  const result = await database().query<{ content_text: string }>(
    "SELECT content_text FROM proactive_deliveries WHERE source_kind = $1 AND source_id = $2 ORDER BY id",
    [kind, sourceId],
  );
  return result.rows.map((row) => row.content_text);
}

export async function noticeRecipients(
  workspace: { readonly familyId: string; readonly ownerUserId: string | null; readonly scope: "family" | "personal" },
): Promise<NoticeRecipient[]> {
  if (workspace.scope === "personal") {
    const owner = await database().query<{ telegram_user_id: string }>(
      `SELECT owner.telegram_user_id FROM users AS owner
       JOIN family_memberships AS membership ON membership.user_id = owner.id AND membership.family_id = $2
       WHERE owner.id = $1`,
      [workspace.ownerUserId, workspace.familyId],
    );
    const row = owner.rows[0];
    return row
      ? [{ addresseeTelegramUserId: row.telegram_user_id, chatId: row.telegram_user_id, chatType: "private", groupId: null, ownerUserId: workspace.ownerUserId }]
      : [];
  }
  const groups = await database().query<{ id: string; owner_telegram_user_id: string; telegram_chat_id: string; telegram_chat_type: "group" | "supergroup" | null }>(
    `SELECT chat.id, chat.telegram_chat_id, chat.telegram_chat_type, owner_user.telegram_user_id AS owner_telegram_user_id
     FROM telegram_groups AS chat
     JOIN LATERAL (
       SELECT membership.user_id FROM family_memberships AS membership
       WHERE membership.family_id = chat.family_id AND membership.role = 'owner'
       ORDER BY membership.created_at, membership.user_id LIMIT 1
     ) AS family_owner ON true
     JOIN users AS owner_user ON owner_user.id = family_owner.user_id
     WHERE chat.family_id = $1 AND chat.type = 'family_private'
     ORDER BY chat.created_at, chat.id`,
    [workspace.familyId],
  );
  return groups.rows.map((row) => ({
    addresseeTelegramUserId: row.owner_telegram_user_id,
    chatId: row.telegram_chat_id,
    chatType: row.telegram_chat_type === "group" || row.telegram_chat_type === "supergroup" ? row.telegram_chat_type : null,
    groupId: row.id,
    ownerUserId: null,
  }));
}

/** Throws the transport's error unchanged: the connector tells the person what it means. */
export async function deliverPrivateMessage(input: { readonly chatId: string; readonly text: string }): Promise<void> {
  await sendTelegramMessage({
    body: { protect_content: true, text: input.text },
    chatId: input.chatId,
    credentials: { botToken: botToken() },
    fetch: fetchWithTimeout(),
  });
}
