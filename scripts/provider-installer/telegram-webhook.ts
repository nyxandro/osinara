/**
 * Telegram webhook registration boundary.
 *
 * Exports:
 * - `TELEGRAM_ALLOWED_UPDATES`: the update types the webhook subscribes to.
 * - `telegramWebhookUrl`: the one address Osinara receives messages at.
 * - `configureTelegramWebhook`: sets and verifies the exact Osinara webhook without dropping updates;
 *   for a bare IP address uploads our own certificate with it.
 * - `TelegramWebhookState` / `readTelegramWebhook`: what Telegram knows and its last delivery error.
 * - `deleteTelegramWebhook`: stops deliveries; waiting messages are kept.
 */
import { isIP } from "node:net";

import { z } from "zod";

import { InstallerError } from "./errors.js";
import {
  callTelegram,
  defaultTelegramTransport,
  TelegramRefusal,
  type TelegramTransport,
} from "./network-adapters.js";

const TELEGRAM_WEBHOOK_PATH = "/v1/telegram";
const MAX_TIMEOUT_MS = 120_000;
const BOT_TOKEN_PATTERN = /^[0-9]+:[A-Za-z0-9_-]+$/u;
const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?!-)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{1,256}$/u;
const CERTIFICATE_PATTERN = /^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/u;
/** The update types the application handles; Telegram keeps the list until the next `setWebhook`. */
export const TELEGRAM_ALLOWED_UPDATES = ["message", "callback_query", "my_chat_member"] as const;

const webhookInfoSchema = z.object({
  has_custom_certificate: z.boolean(),
  last_error_date: z.number().optional(),
  last_error_message: z.string().optional(),
  pending_update_count: z.number(),
  url: z.string(),
});

export interface ConfigureTelegramWebhookOptions extends TelegramTransport {
  /** Our own certificate; given exactly when `hostname` is a bare IP address. */
  readonly certificatePem?: string | undefined;
  readonly hostname: string;
  readonly secretToken: string;
  readonly token: string;
}

export interface TelegramWebhookState {
  readonly hasCustomCertificate: boolean;
  /** Stays after deliveries have recovered: compare `lastErrorAt` before calling it a trouble. */
  readonly lastErrorAt: Date | null;
  readonly lastErrorMessage: string | null;
  readonly pendingUpdateCount: number;
  /** Empty when no webhook is set. */
  readonly url: string;
}

export function telegramWebhookUrl(hostname: string): string {
  return `https://${hostname}${TELEGRAM_WEBHOOK_PATH}`;
}

interface Refusal {
  readonly code: string;
  readonly hint: string;
  readonly message: string;
}

function explainRefusal({ description, rejectsToken, retryAfterSeconds, status }: TelegramRefusal): Refusal {
  if (rejectsToken) {
    return {
      code: "OSINARA_INSTALL_TELEGRAM_TOKEN_REJECTED",
      hint: "Возьмите действующий токен у @BotFather: команда /token, затем выберите бота",
      message: "Telegram больше не принимает токен бота: его заменили новым или удалили бота",
    };
  }
  const code = "OSINARA_INSTALL_TELEGRAM_WEBHOOK_SET_FAILED";
  if (status === 429) {
    return {
      code,
      hint: `Подождите ${retryAfterSeconds === undefined ? "минуту" : `${retryAfterSeconds} с`} и попробуйте ещё раз`,
      message: "Telegram просит не обращаться к нему так часто",
    };
  }
  if (/resolve|getaddrinfo|name or service not known|no address associated/iu.test(description)) {
    return {
      code,
      hint: "Если запись в настройках домена добавили недавно, подождите несколько минут и попробуйте ещё раз",
      message: "Telegram пока не видит, на какой сервер ведёт имя бота",
    };
  }
  if (/is reserved|IPv6-only|invalid IP address/iu.test(description)) {
    return {
      code,
      hint: "Имя должно вести на публичный адрес IPv4 этого сервера: проверьте запись типа A в настройках домена",
      message: "Адрес, на который ведёт имя бота, недоступен из интернета",
    };
  }
  if (/certificate/iu.test(description)) {
    return {
      code,
      hint: "Повторите команду установки: она создаст сертификат заново",
      message: "Telegram не принял собственный сертификат сервера",
    };
  }
  return {
    code,
    hint: "Попробуйте ещё раз через минуту",
    message: `Telegram отказался выполнить запрос. Его ответ: «${description}»`,
  };
}

async function askTelegram(
  transport: TelegramTransport,
  token: string,
  method: "deleteWebhook" | "getWebhookInfo" | "setWebhook",
  body?: FormData | Readonly<Record<string, unknown>>,
): Promise<unknown> {
  try {
    return await callTelegram(transport, token, method, body);
  } catch (error) {
    if (!(error instanceof TelegramRefusal)) throw error;
    const { code, hint, message } = explainRefusal(error);
    throw new InstallerError(code, message, { cause: error, hint });
  }
}

export async function readTelegramWebhook(
  token: string,
  transport: TelegramTransport = defaultTelegramTransport(),
): Promise<TelegramWebhookState> {
  const parsed = webhookInfoSchema.safeParse(await askTelegram(transport, token, "getWebhookInfo"));
  if (!parsed.success) {
    throw new InstallerError(
      "OSINARA_INSTALL_TELEGRAM_WEBHOOK_STATE_INVALID",
      "Telegram ответил о доставке сообщений непонятно",
      { cause: parsed.error, hint: "Подождите минуту и попробуйте ещё раз" },
    );
  }
  const info = parsed.data;
  return {
    hasCustomCertificate: info.has_custom_certificate,
    lastErrorAt: info.last_error_date === undefined ? null : new Date(info.last_error_date * 1_000),
    lastErrorMessage: info.last_error_message ?? null,
    pendingUpdateCount: info.pending_update_count,
    url: info.url,
  };
}

export async function deleteTelegramWebhook(
  token: string,
  transport: TelegramTransport = defaultTelegramTransport(),
): Promise<void> {
  await askTelegram(transport, token, "deleteWebhook", {});
}

/** Telegram takes a certificate only as an uploaded file; its text in a JSON field is refused. */
function withCertificate(registration: Readonly<Record<string, unknown>>, certificatePem: string): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(registration)) {
    form.set(name, typeof value === "string" ? value : JSON.stringify(value));
  }
  form.set("certificate", new Blob([certificatePem], { type: "application/x-pem-file" }), "osinara.pem");
  return form;
}

/** Registers the exact public target and confirms Telegram persisted the same URL. */
export async function configureTelegramWebhook(
  options: ConfigureTelegramWebhookOptions,
): Promise<void> {
  const { certificatePem, hostname, secretToken, timeoutMs, token } = options;
  if (
    !BOT_TOKEN_PATTERN.test(token)
    || !HOSTNAME_PATTERN.test(hostname)
    || !SECRET_PATTERN.test(secretToken)
    || (isIP(hostname) === 4) !== (certificatePem !== undefined)
    || (certificatePem !== undefined && !CERTIFICATE_PATTERN.test(certificatePem))
    || !Number.isInteger(timeoutMs)
    || timeoutMs < 1
    || timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new InstallerError(
      "OSINARA_INSTALL_TELEGRAM_WEBHOOK_INPUT_INVALID",
      "Для подключения бота к Telegram переданы некорректные адрес, токен, секрет или сертификат",
      { hint: "Повторите команду установки. Если ошибка останется, сообщите её код разработчику" },
    );
  }

  const url = telegramWebhookUrl(hostname);
  const registration = {
    // `my_chat_member`: the bot removed from or added back to a group (#465).
    allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
    secret_token: secretToken,
    url,
  };
  await askTelegram(
    options,
    token,
    "setWebhook",
    certificatePem === undefined ? registration : withCertificate(registration, certificatePem),
  );

  const registered = await readTelegramWebhook(token, options);
  if (registered.url !== url || registered.hasCustomCertificate !== (certificatePem !== undefined)) {
    throw new InstallerError(
      "OSINARA_INSTALL_TELEGRAM_WEBHOOK_VERIFY_FAILED",
      "Telegram принял адрес сервера, но не сохранил его",
      {
        cause: new Error(
          `webhook url matches=${registered.url === url} custom certificate=${registered.hasCustomCertificate}`,
        ),
        hint: "Проверьте, не пользуется ли этим же токеном другая программа, и повторите команду установки",
      },
    );
  }
}
