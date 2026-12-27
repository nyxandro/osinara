/**
 * Capture of a connector's secret from a private message, before the message is queued (#596).
 *
 * Exports:
 * - `ConnectorSecretCaptureDependencies`: the installed connectors, the sender's account and Telegram.
 * - `createConnectorSecretCapture`: decides whether a verified update carries a connector's secret.
 * - `captureConnectorSecret`: the production capture used by the Telegram webhook.
 *
 * A private message of a person with an account whose text matches a secret pattern of any installed connector,
 * loaded or failed, never reaches the queue, the history or the model. Telegram gets its answer at once; then the
 * message is deleted and the connector's `take` gets it with the verified sender, and tells the person the outcome
 * itself. A connector that failed to load, or a `take` that throws, leaves the person a notice to send it again
 * later (`AGENT_CONNECTOR_CAPTURE_FAILED`). A sender without an account goes on unchanged: the application refuses
 * them before any model.
 *
 * Key constructs:
 * - The patterns are data of the declaration, so a connector that is down still keeps its secrets from the model.
 * - What the log keeps of a failure has every match of the connector's patterns cut out: an error of `take` may
 *   quote the secret it refused.
 */
import { TELEGRAM_API_REQUEST_TIMEOUT_MS } from "../config.js";
import { callTelegramApi, sendTelegramMessage } from "../runtime/telegram/api.js";
import { FAILED_CONNECTORS, LOADED_CONNECTORS } from "../connectors/loaded-connectors.js";
import type { ConnectorCaller, ConnectorDeclaration, ConnectorRuntime } from "../connectors/host/contract.js";
import { privateChatCaller } from "./connector-caller.js";
import { errorCauseFields } from "./error-cause.js";
import type { FamilyIdentity } from "./family-access.js";
import type { MessageCapture, MessageCaptureOutcome } from "./message-capture.js";
import { telegramForumTopicId } from "./telegram-group-message-storage.js";
import { telegramRepository } from "./telegram-repository.js";

export interface ConnectorSecretCaptureDependencies {
  callerFor(identity: FamilyIdentity, telegramUserId: string): Promise<ConnectorCaller>;
  /** Every installed connector in list order; a failed one has no runtime. */
  connectors: readonly { readonly declaration: ConnectorDeclaration; readonly runtime: Pick<ConnectorRuntime, "capture"> | null }[];
  findIdentity(telegramUserId: string): Promise<FamilyIdentity | null>;
  telegram: {
    deleteMessage(chatId: string, messageId: string): Promise<void>;
    sendMessage(chatId: string, text: string, messageThreadId: string | null): Promise<void>;
  };
}

const FORWARDED: MessageCaptureOutcome = { kind: "forwarded" };
const CONSUMED: MessageCaptureOutcome = { kind: "consumed" };

function failedNotice(title: string, deleted: boolean): string {
  return [
    `Не удалось обработать сообщение: в нём может быть ключ для подключения «${title}», поэтому агенту оно не передано.`,
    deleted ? "Сообщение удалено из чата." : "⚠️ Удалить его из чата не удалось — удалите его вручную.",
    "Пришлите его ещё раз чуть позже. Код: AGENT_CONNECTOR_CAPTURE_FAILED",
  ].join(" ");
}

function undeletedNotice(title: string): string {
  return `⚠️ Не удалось удалить сообщение с ключом для подключения «${title}» — удалите его вручную.`;
}

function everyMatch(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
}

function withoutSecrets(patterns: readonly RegExp[]): (text: string) => string {
  return (text) => patterns.reduce((cleaned, pattern) => cleaned.replace(everyMatch(pattern), "[secret]"), text);
}

export function createConnectorSecretCapture(dependencies: ConnectorSecretCaptureDependencies): MessageCapture {
  const deleted = async (connector: string, chatId: string, messageId: string): Promise<boolean> => {
    try {
      await dependencies.telegram.deleteMessage(chatId, messageId);
      return true;
    } catch (error) {
      console.error(JSON.stringify({ code: "AGENT_CONNECTOR_CAPTURE_DELETE_FAILED", connector, ...errorCauseFields(error) }));
      return false;
    }
  };

  const notify = async (connector: string, message: { readonly chatId: string; readonly messageThreadId: string | null }, text: string): Promise<void> => {
    try {
      await dependencies.telegram.sendMessage(message.chatId, text, message.messageThreadId);
    } catch (error) {
      console.error(JSON.stringify({ code: "AGENT_CONNECTOR_CAPTURE_NOTICE_FAILED", connector, ...errorCauseFields(error) }));
    }
  };

  const handOver = async (
    { declaration, runtime }: ConnectorSecretCaptureDependencies["connectors"][number],
    caller: ConnectorCaller,
    message: { readonly chatId: string; readonly messageId: string; readonly messageThreadId: string | null; readonly text: string },
  ): Promise<void> => {
    const removed = await deleted(declaration.name, message.chatId, message.messageId);
    try {
      if (runtime?.capture === undefined) throw new Error("AGENT_CONNECTOR_UNAVAILABLE: the connector failed to load");
      await runtime.capture.take({ chatId: message.chatId, messageId: message.messageId, text: message.text }, caller);
      if (!removed) await notify(declaration.name, message, undeletedNotice(declaration.title));
    } catch (error) {
      console.error(JSON.stringify({
        code: "AGENT_CONNECTOR_CAPTURE_FAILED",
        connector: declaration.name,
        ...errorCauseFields(error, { redact: withoutSecrets(declaration.secretPatterns) }),
      }));
      await notify(declaration.name, message, failedNotice(declaration.title, removed));
    }
  };

  return async (update, _updateId, waitUntil) => {
    if (update.kind !== "message") return FORWARDED;
    const message = update.message;
    if (message.chat.type !== "private" || message.from?.id !== message.chat.id) return FORWARDED;
    const text = message.text || message.caption;
    // `search` ignores a pattern's own position, so a declared `g` flag cannot skip a match.
    const connector = text === ""
      ? undefined
      : dependencies.connectors.find(({ declaration }) => declaration.secretPatterns.some((pattern) => text.search(pattern) !== -1));
    if (connector === undefined) return FORWARDED;
    const identity = await dependencies.findIdentity(message.from.id);
    if (identity === null) return FORWARDED;
    const caller = await dependencies.callerFor(identity, message.from.id);
    waitUntil(handOver(connector, caller, { chatId: message.chat.id, messageId: message.messageId, messageThreadId: telegramForumTopicId(message), text }));
    return CONSUMED;
  };
}

function botToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("AGENT_TELEGRAM_CONFIG_MISSING: TELEGRAM_BOT_TOKEN is not set");
  return token;
}

const fetchWithTimeout = (): typeof fetch =>
  (request, init) => fetch(request, { ...init, signal: AbortSignal.timeout(TELEGRAM_API_REQUEST_TIMEOUT_MS) });

export const captureConnectorSecret = createConnectorSecretCapture({
  callerFor: privateChatCaller,
  connectors: [
    ...LOADED_CONNECTORS.map(({ declaration, runtime }) => ({ declaration, runtime })),
    ...FAILED_CONNECTORS.map(({ declaration }) => ({ declaration, runtime: null })),
  ],
  findIdentity: (telegramUserId) => telegramRepository.findIdentity(telegramUserId),
  telegram: {
    async deleteMessage(chatId, messageId) {
      const response = await callTelegramApi({
        body: { chat_id: chatId, message_id: Number(messageId) },
        botToken: botToken(),
        fetch: fetchWithTimeout(),
        method: "deleteMessage",
      });
      if (!response.ok) throw new Error(`AGENT_CONNECTOR_CAPTURE_TELEGRAM_REJECTED: Telegram rejected deleteMessage with HTTP ${response.status}`);
    },
    async sendMessage(chatId, text, messageThreadId) {
      await sendTelegramMessage({ body: { ...(messageThreadId === null ? {} : { message_thread_id: Number(messageThreadId) }), text }, chatId, credentials: { botToken: botToken() }, fetch: fetchWithTimeout() });
    },
  },
});
