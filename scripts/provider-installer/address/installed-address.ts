/**
 * Whether an installed Osinara can be reached from outside: its address and its link with Telegram.
 *
 * Exports:
 * - `InstalledAddress`: the address as `/opt/osinara/tls` describes it.
 * - `checkInstalledAddress`: HTTPS as the outside world sees it.
 * - `checkTelegramDelivery`: whether messages are really coming to this server.
 * - `restoreTelegramWebhook`: tells Telegram our address, secret and certificate again; a different
 *   address is left alone, because the bot may have been moved to another server on purpose.
 */
import type { TlsMode } from "../contracts.js";
import { usesOwnCertificate } from "../host-contracts.js";
import {
  configureTelegramWebhook,
  telegramWebhookUrl,
  type ConfigureTelegramWebhookOptions,
  type TelegramWebhookState,
} from "../telegram-webhook.js";
import { parseAcmeFailure } from "./acme-failure.js";
import type { Explanation } from "./explanation.js";
import {
  connectionTrouble,
  explainHttpsFailure,
  HEALTH_PATH,
  isHealthy,
  OWN_PROXY_ADDRESS,
  type RequestPublicHealth,
} from "./https-proof.js";
import { explainDeliveryError } from "./telegram-delivery.js";

/**
 * Telegram repeats a failed delivery at least every two minutes, so an older error with messages
 * waiting right now is just a burst that is being delivered.
 */
const CURRENT_ERROR_AGE_MS = 10 * 60 * 1_000;

export interface InstalledAddress {
  readonly hostname: string;
  readonly mode: TlsMode;
  /** Our certificate for a bare IP address; absent for a name. */
  readonly ownCertificatePem?: string | undefined;
}

export type AddressFinding =
  | (Explanation & { readonly ok: false })
  | { readonly detail: string; readonly ok: true };

export interface InstalledAddressProbes {
  /** Recent log of Osinara's own Traefik; called only in `managed` mode. */
  readonly readProxyLogs: () => Promise<string>;
  readonly requestHealth: RequestPublicHealth;
}

export async function checkInstalledAddress(
  { hostname, mode, ownCertificatePem }: InstalledAddress,
  { readProxyLogs, requestHealth }: InstalledAddressProbes,
): Promise<AddressFinding> {
  const address = `https://${hostname}`;
  const request = { ca: ownCertificatePem, url: `${address}${HEALTH_PATH}` };
  const ownsProxy = mode === "managed";
  const outside = await requestHealth(request);
  if (isHealthy(outside)) return { detail: address, ok: true };

  if (ownsProxy && outside.tls === "none" && connectionTrouble(outside) !== "dns") {
    // Many providers do not let a server reach its own public address, which says nothing about others.
    const inside = await requestHealth({ ...request, connectTo: OWN_PROXY_ADDRESS });
    if (isHealthy(inside)) {
      return {
        detail: `${address} отвечает, но сам сервер свой внешний адрес не видит. Так бывает у некоторых хостеров; доходят ли сообщения, показывает проверка Telegram`,
        ok: true,
      };
    }
    return { ...explainHttpsFailure(hostname, inside, ownsProxy), ok: false };
  }
  if (ownsProxy && outside.tls === "untrusted" && !usesOwnCertificate(hostname)) {
    const refusal = parseAcmeFailure(await readProxyLogs(), { hostname, since: new Date(0) });
    if (refusal !== null) return { ...refusal, ok: false };
  }
  return { ...explainHttpsFailure(hostname, outside, ownsProxy), ok: false };
}

export function checkTelegramDelivery(
  { hostname }: InstalledAddress,
  webhook: TelegramWebhookState,
  now: Date,
): AddressFinding {
  if (webhook.url === "") {
    return {
      code: "OSINARA_TELEGRAM_WEBHOOK_MISSING",
      hint: "Если токен этого бота указан ещё в какой-то программе, остановите её. Затем выполните: osinara restart",
      message: "Telegram не знает, на какой сервер отправлять сообщения бота",
      ok: false,
    };
  }
  if (webhook.url !== telegramWebhookUrl(hostname)) {
    return {
      // The path may be somebody else's secret, so only the host is named.
      cause: new Error(`webhook host ${URL.parse(webhook.url)?.host ?? "unknown"}`),
      code: "OSINARA_TELEGRAM_WEBHOOK_FOREIGN",
      hint: "Если вы перенесли бота на другой сервер, так и должно быть. Если нет, повторите здесь команду установки: она спросит и вернёт бота на этот сервер, ничего больше не меняя",
      message: `Telegram отправляет сообщения бота не сюда, а на ${URL.parse(webhook.url)?.host ?? "другой адрес"}`,
      ok: false,
    };
  }
  if (webhook.hasCustomCertificate !== usesOwnCertificate(hostname)) {
    return {
      code: "OSINARA_TELEGRAM_WEBHOOK_CERTIFICATE",
      hint: "Выполните: osinara restart",
      message: "У Telegram нет подходящего сертификата этого сервера, поэтому сообщения бота не доходят",
      ok: false,
    };
  }
  const { lastErrorAt, lastErrorMessage, pendingUpdateCount } = webhook;
  const failsNow = pendingUpdateCount > 0
    && lastErrorAt !== null
    && now.getTime() - lastErrorAt.getTime() < CURRENT_ERROR_AGE_MS;
  if (failsNow && lastErrorMessage !== null) {
    const explanation = explainDeliveryError(lastErrorMessage);
    return { ...explanation, message: `${explanation.message}. Ждут доставки: ${pendingUpdateCount}`, ok: false };
  }
  return { detail: "сообщения доходят", ok: true };
}

export async function restoreTelegramWebhook(
  { hostname, ownCertificatePem }: InstalledAddress,
  webhook: TelegramWebhookState,
  credentials: Omit<ConfigureTelegramWebhookOptions, "certificatePem" | "hostname">,
): Promise<"foreign" | "registered"> {
  if (webhook.url !== "" && webhook.url !== telegramWebhookUrl(hostname)) return "foreign";
  await configureTelegramWebhook({ ...credentials, certificatePem: ownCertificatePem, hostname });
  return "registered";
}
