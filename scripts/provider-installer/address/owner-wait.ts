/**
 * Waiting until the owner presses "Start" in Telegram.
 *
 * Exports:
 * - `waitForOwner`: resolves when the owner has connected, the link expired or the person stopped waiting.
 * - `OwnerWaitStatus`: what is worth telling meanwhile.
 *
 * The press travels from Telegram to the server, so this is the first moment a closed port shows
 * itself. Telegram keeps the message and tries again, therefore a trouble is told and waiting goes on:
 * opening the port is enough, nothing has to be pressed again.
 */
import type { TelegramWebhookState } from "../telegram-webhook.js";
import type { Explanation } from "./explanation.js";
import { explainDeliveryError } from "./telegram-delivery.js";

const POLL_INTERVAL_MS = 3_000;

export type OwnerWaitStatus =
  | (Explanation & { readonly kind: "delivery-problem" })
  /** One check did not work; the next one follows, so this is for the log and at most a soft notice. */
  | { readonly error: unknown; readonly kind: "check-failed" };

export interface OwnerWaitInput {
  readonly clock: () => Date;
  readonly expiresAt: Date;
  readonly hasOwner: () => Promise<boolean>;
  /** Called once for every new trouble, not for each poll that repeats it. */
  readonly onStatus: (status: OwnerWaitStatus) => void;
  readonly readWebhook: () => Promise<TelegramWebhookState>;
  readonly signal: AbortSignal;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

export type OwnerWaitResult = "connected" | "expired" | "stopped";

function describeWebhook(webhook: TelegramWebhookState, address: string, startedAt: Date): Explanation | null {
  if (webhook.url === "" || webhook.url !== address) {
    return {
      // The path may be somebody else's secret, so only the host is named.
      cause: new Error(`webhook host changed to ${URL.parse(webhook.url)?.host ?? "none"}`),
      code: "OSINARA_TELEGRAM_WEBHOOK_TAKEN",
      hint: "Остановите другую программу, где указан тот же токен, или создайте в @BotFather отдельного бота, а потом повторите команду установки",
      message: "Сообщения этого бота перестали приходить на сервер: его токеном пользуется другая программа",
    };
  }
  const { lastErrorAt, lastErrorMessage } = webhook;
  if (lastErrorAt === null || lastErrorMessage === null) return null;
  // Telegram counts whole seconds, and the error of an earlier attempt stays in its report for good.
  if (lastErrorAt.getTime() < Math.floor(startedAt.getTime() / 1_000) * 1_000) return null;
  return explainDeliveryError(lastErrorMessage);
}

export async function waitForOwner(input: OwnerWaitInput): Promise<OwnerWaitResult> {
  const { clock, expiresAt, hasOwner, onStatus, readWebhook, signal, sleep } = input;
  const startedAt = clock();
  const stopped = new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  let address: string | undefined;
  const told = new Set<string>();
  const tell = (key: string, status: OwnerWaitStatus): void => {
    if (told.has(key)) return;
    told.add(key);
    onStatus(status);
  };
  /** One failed poll must not end an installation that is otherwise complete. */
  const poll = async <T>(check: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await check();
    } catch (error) {
      tell(`check-failed ${String(error)}`, { error, kind: "check-failed" });
      return undefined;
    }
  };

  for (;;) {
    if (signal.aborted) return "stopped";
    if (await poll(hasOwner) === true) return "connected";
    if (signal.aborted) return "stopped";
    if (clock().getTime() >= expiresAt.getTime()) return "expired";

    const webhook = await poll(readWebhook);
    if (webhook !== undefined) {
      address ??= webhook.url;
      const trouble = describeWebhook(webhook, address, startedAt);
      if (trouble !== null) tell(`${trouble.code} ${trouble.message}`, { ...trouble, kind: "delivery-problem" });
    }
    const pause = sleep(POLL_INTERVAL_MS).catch((error: unknown) => {
      // A stop also cuts the pause short, and leaving here is not a failure: everything is installed.
      if (!signal.aborted) throw error;
    });
    await Promise.race([pause, stopped]);
  }
}
