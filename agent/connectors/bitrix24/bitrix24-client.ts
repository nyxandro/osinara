/**
 * The agent's bot in Bitrix24 (#597): `imbot.v2` calls through the owner's incoming webhook.
 *
 * Exports:
 * - `Bitrix24Webhook`, `Bitrix24Bot`: an opened webhook and bot, built where a call is made, never stored open.
 * - `Bitrix24ChatRef`: a chat as a call names it: its `chatNNN` and the title errors show.
 * - `Bitrix24Event`, `Bitrix24ContextMessage`: what the calls return.
 * - `createBitrix24Client`: the calls over an injected `fetch` and clock.
 * - `bitrix24Client`: the process's one client, so polling and tools share one pace per portal.
 *
 * Key constructs:
 * - Bitrix24 allows 2 calls a second per application on a portal: each call takes the next free half-second
 *   slot of its portal before it starts. Nothing is repeated automatically.
 * - The address `https://{host}/rest/{user}/{token}/{method}` is built for each call and never logged.
 * - Bitrix's documentation (b24-rest-docs, chat-bots-v2, 2026-12-04) fixes the methods and fields below.
 */
import { z } from "zod";

import { connectorLog, errorCauseFields } from "../host/log.js";
import { AppError } from "../host/tools.js";
import {
  type Bitrix24Call,
  bitrixRefusal,
  redactSecrets,
  responseInvalid,
  transportFailure,
} from "./bitrix24-errors.js";
import { BITRIX24_DECLARATION } from "./connector.js";

const PORTAL_CALL_INTERVAL_MS = 500;
const CALL_TIMEOUT_MS = 30_000;
// A 50 MB archive part travels as base64, about 67 MB, in one request.
const UPLOAD_TIMEOUT_MS = 300_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MEGABYTE = 1024 * 1024;

const log = connectorLog(BITRIX24_DECLARATION.name);

export interface Bitrix24Webhook {
  readonly host: string;
  readonly token: string;
  readonly userId: number;
}

export interface Bitrix24Bot {
  readonly id: number;
  readonly token: string;
}

export interface Bitrix24ChatRef {
  readonly dialogId: string;
  readonly title: string;
}

interface ClientDependencies {
  fetch: typeof globalThis.fetch;
  now(): number;
  sleep(milliseconds: number): Promise<void>;
}

const positiveInteger = z.number().int().positive();

const ERROR_ANSWER = z.object({ error: z.string().min(1), error_description: z.string().optional() });

const EVENTS = z.object({
  events: z.array(z.object({
    data: z.record(z.string(), z.unknown()),
    eventId: positiveInteger,
    type: z.string().min(1),
  })),
  hasMore: z.boolean(),
  nextOffset: z.number().int().nonnegative(),
});

const CONTEXT = z.object({
  hasNextPage: z.boolean(),
  hasPrevPage: z.boolean(),
  messages: z.array(z.object({
    authorId: z.number().int().nonnegative(),
    // getContext takes only a message's number, so the chat it answers from is checked by this field.
    chatId: positiveInteger,
    date: z.string(),
    id: positiveInteger,
    isSystem: z.boolean(),
    params: z.unknown(),
    text: z.string(),
  })),
  users: z.array(z.object({ bot: z.boolean(), id: z.number().int().nullable(), name: z.string() })),
});

export type Bitrix24Event = z.infer<typeof EVENTS>["events"][number];
export type Bitrix24ContextMessage = z.infer<typeof CONTEXT>["messages"][number];

function webhookAddress(webhook: Bitrix24Webhook, method: string): string {
  return `https://${webhook.host}/rest/${webhook.userId}/${encodeURIComponent(webhook.token)}/${method}`;
}

// The address carries the token URL-encoded; an error may echo either spelling.
function webhookSecrets(webhook: Bitrix24Webhook): string[] {
  const encoded = encodeURIComponent(webhook.token);
  return encoded === webhook.token ? [webhook.token] : [webhook.token, encoded];
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not JSON: a proxy's or a server's error page; the status decides what it means.
    return undefined;
  }
}

function createPacer(dependencies: ClientDependencies) {
  const nextSlot = new Map<string, number>();
  return async (host: string): Promise<void> => {
    const slot = Math.max(dependencies.now(), nextSlot.get(host) ?? 0);
    nextSlot.set(host, slot + PORTAL_CALL_INTERVAL_MS);
    const wait = slot - dependencies.now();
    if (wait > 0) await dependencies.sleep(wait);
  };
}

export function createBitrix24Client(dependencies: ClientDependencies) {
  const pace = createPacer(dependencies);

  /** Logs a failed call once, here, where its method and duration are known; the caller only decides. */
  function failed(call: Bitrix24Call, started: number, error: AppError): AppError {
    const fields = {
      // The connector's code, then the deepest cause: the socket code of a dropped connection.
      ...errorCauseFields(error, { redact: (text) => redactSecrets(text, call.secrets) }),
      ...(error.details ?? {}),
      durationMs: dependencies.now() - started,
      method: call.method,
    };
    if (error.isExpectedRefusal) log.warn("AGENT_BITRIX24_CALL_FAILED", fields);
    else log.error("AGENT_BITRIX24_CALL_FAILED", fields);
    return error;
  }

  async function call<T>(
    webhook: Bitrix24Webhook,
    method: string,
    params: Record<string, unknown>,
    result: z.ZodType<T>,
    options: {
      bot?: Bitrix24Bot;
      chat?: Bitrix24ChatRef;
      safeToRepeat: boolean;
      /** Secrets the parameters carry beyond the webhook and the bot, such as a token being registered. */
      secrets?: readonly string[];
      timeoutMs?: number;
    },
  ): Promise<T> {
    const context: Bitrix24Call = {
      ...(options.chat === undefined ? {} : { chat: options.chat }),
      method,
      safeToRepeat: options.safeToRepeat,
      secrets: [
        ...webhookSecrets(webhook),
        ...(options.bot === undefined ? [] : [options.bot.token]),
        ...(options.secrets ?? []),
      ],
    };
    const body = options.bot === undefined ? params : { botId: options.bot.id, botToken: options.bot.token, ...params };
    await pace(webhook.host);
    const started = dependencies.now();
    let response: Response;
    let text: string;
    try {
      response = await dependencies.fetch(webhookAddress(webhook, method), {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
        signal: AbortSignal.timeout(options.timeoutMs ?? CALL_TIMEOUT_MS),
      });
    } catch (error) {
      throw failed(context, started, transportFailure(context, null, error));
    }
    try {
      text = await response.text();
    } catch (error) {
      throw failed(context, started, transportFailure(context, response.status, error));
    }
    const answer = parsed(text);
    const refusal = ERROR_ANSWER.safeParse(answer);
    if (refusal.success) {
      throw failed(context, started, bitrixRefusal(context, response.status, refusal.data.error, refusal.data.error_description ?? ""));
    }
    if (!response.ok) {
      throw failed(context, started, transportFailure(context, response.status, new Error(`HTTP ${response.status} without an error answer`)));
    }
    const value = z.object({ result }).safeParse(answer);
    if (!value.success) throw failed(context, started, responseInvalid(context));
    return value.data.result;
  }

  async function download(webhook: Bitrix24Webhook, bot: Bitrix24Bot, address: string, maxBytes: number): Promise<Buffer> {
    const context: Bitrix24Call = {
      method: "imbot.v2.File.download:content",
      safeToRepeat: true,
      secrets: [...webhookSecrets(webhook), bot.token, address],
    };
    const started = dependencies.now();
    const tooLarge = () => new AppError(
      "AGENT_BITRIX24_FILE_TOO_LARGE",
      `Файл из Битрикс24 больше ${Math.floor(maxBytes / MEGABYTE)} МБ — агент его не скачивает.`,
      { details: { maxBytes }, isExpectedRefusal: true },
    );
    try {
      const response = await dependencies.fetch(address, { method: "GET", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const declared = Number(response.headers.get("content-length") ?? Number.NaN);
      if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
      // A missing or wrong length is not trusted: reading stops as soon as the limit is passed.
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (response.body === null) return Buffer.alloc(0);
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        // Leaving the loop cancels the stream, so the rest of the file is not downloaded.
        if (size > maxBytes) throw tooLarge();
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      throw failed(context, started, error instanceof AppError ? error : transportFailure(context, null, error));
    }
  }

  return {
    async registerBot(webhook: Bitrix24Webhook, bot: { code: string; name: string; token: string; type: "supervisor" }) {
      const registered = await call(webhook, "imbot.v2.Bot.register", {
        fields: { botToken: bot.token, code: bot.code, eventMode: "fetch", properties: { name: bot.name }, type: bot.type },
      }, z.object({ bot: z.object({ id: positiveInteger }) }), { safeToRepeat: true, secrets: [bot.token] });
      return { botId: registered.bot.id };
    },

    async unregisterBot(webhook: Bitrix24Webhook, bot: Bitrix24Bot): Promise<void> {
      await call(webhook, "imbot.v2.Bot.unregister", {}, z.object({ result: z.boolean() }), { bot, safeToRepeat: true });
    },

    /** The webhook's own rights; the base scope is not listed. */
    async scopes(webhook: Bitrix24Webhook): Promise<string[]> {
      return await call(webhook, "scope", {}, z.array(z.string()), { safeToRepeat: true });
    },

    async revision(webhook: Bitrix24Webhook): Promise<{ rest: number }> {
      return await call(webhook, "imbot.v2.Revision.get", {}, z.object({ rest: z.number().int() }), { safeToRepeat: true });
    },

    /** Events from `offset`; passing an offset confirms and deletes the events before it. */
    async events(webhook: Bitrix24Webhook, bot: Bitrix24Bot, page: { limit: number; offset: number }) {
      return await call(webhook, "imbot.v2.Event.get", { limit: page.limit, offset: page.offset }, EVENTS, { bot, safeToRepeat: true });
    },

    async chat(webhook: Bitrix24Webhook, bot: Bitrix24Bot, chat: Bitrix24ChatRef) {
      const found = await call(webhook, "imbot.v2.Chat.get", { dialogId: chat.dialogId }, z.object({
        // `role` is the bot's own: `guest` in an open chat it does not belong to, which Chat.get still returns.
        chat: z.object({ dialogId: z.string(), id: positiveInteger, name: z.string(), role: z.string(), type: z.string() }),
      }), { bot, chat, safeToRepeat: true });
      return found.chat;
    },

    async sendMessage(webhook: Bitrix24Webhook, bot: Bitrix24Bot, message: { chat: Bitrix24ChatRef; replyId?: number; text: string }) {
      const sent = await call(webhook, "imbot.v2.Chat.Message.send", {
        dialogId: message.chat.dialogId,
        fields: { message: message.text, replyId: message.replyId },
      }, z.object({ id: positiveInteger }), { bot, chat: message.chat, safeToRepeat: false });
      return { messageId: sent.id };
    },

    async uploadFile(webhook: Bitrix24Webhook, bot: Bitrix24Bot, file: { chat: Bitrix24ChatRef; content: Buffer; message?: string; name: string }) {
      const uploaded = await call(webhook, "imbot.v2.File.upload", {
        dialogId: file.chat.dialogId,
        fields: { content: file.content.toString("base64"), message: file.message, name: file.name },
      }, z.object({ file: z.object({ id: positiveInteger }), messageId: positiveInteger }), {
        bot, chat: file.chat, safeToRepeat: false, timeoutMs: UPLOAD_TIMEOUT_MS,
      });
      return { fileId: uploaded.file.id, messageId: uploaded.messageId };
    },

    /** Up to `range` messages on each side of `messageId`, oldest first; only a supervisor bot may read. */
    async messageContext(webhook: Bitrix24Webhook, bot: Bitrix24Bot, request: { chat: Bitrix24ChatRef; messageId: number; range: number }) {
      return await call(webhook, "imbot.v2.Chat.Message.getContext", { messageId: request.messageId, range: request.range }, CONTEXT, {
        bot, chat: request.chat, safeToRepeat: true,
      });
    },

    /** A file's bytes through the one-time address Bitrix gives for it. */
    async downloadFile(webhook: Bitrix24Webhook, bot: Bitrix24Bot, request: { fileId: number; maxBytes: number }): Promise<Buffer> {
      // Bitrix gives the address on the portal itself; any other host is not followed, so an answer cannot
      // send the server to an address of its choosing.
      const onPortal = z.url().refine((address) => {
        const url = new URL(address);
        return url.protocol === "https:" && url.host === webhook.host;
      });
      const link = await call(webhook, "imbot.v2.File.download", { fileId: request.fileId }, z.object({ downloadUrl: onPortal }), {
        bot, safeToRepeat: true,
      });
      return await download(webhook, bot, link.downloadUrl, request.maxBytes);
    },
  };
}

export type Bitrix24Client = ReturnType<typeof createBitrix24Client>;

export const bitrix24Client = createBitrix24Client({
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
});
