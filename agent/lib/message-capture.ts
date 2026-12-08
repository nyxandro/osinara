/**
 * Captures that take a verified Telegram update out before it is queued.
 *
 * Exports:
 * - `MessageCaptureOutcome`: what the webhook does with the update next.
 * - `MessageCapture`: one capture; `waitUntil` carries work that may finish after Telegram has its answer.
 * - `captureInOrder`: runs captures in order; the first that does not forward the update decides.
 *
 * A captured message never reaches the queue, the history or the model, so the order is the order of trust:
 * the awaited API key first, then the connectors' secrets.
 */
import type { JsonObject } from "../runtime/json.js";
import type { TelegramUpdate } from "../runtime/telegram/inbound.js";

export type MessageCaptureOutcome =
  /** Not a captured message: it goes on to the agent unchanged. */
  | { readonly kind: "forwarded" }
  /** Withheld: nothing of it reaches the queue. */
  | { readonly kind: "consumed" }
  /** The message goes on with the application's notice in place of what was taken out. */
  | { readonly kind: "replaced"; readonly raw: JsonObject; readonly update: TelegramUpdate };

export type MessageCapture = (
  update: TelegramUpdate,
  updateId: string,
  waitUntil: (work: Promise<unknown>) => void,
) => Promise<MessageCaptureOutcome>;

export function captureInOrder(captures: readonly MessageCapture[]): MessageCapture {
  return async (update, updateId, waitUntil) => {
    for (const capture of captures) {
      const outcome = await capture(update, updateId, waitUntil);
      if (outcome.kind !== "forwarded") return outcome;
    }
    return { kind: "forwarded" };
  };
}
