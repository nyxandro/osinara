/**
 * The webhook address the owner sends, taken apart (#597).
 *
 * Exports:
 * - `CapturedWebhook`: the portal, the webhook's user and token, and whether the message held only the address.
 * - `parseWebhook`: the first webhook address of a message, or null.
 *
 * The portal's name is case-insensitive and kept in lower case, so the same portal is recognised however it was
 * typed; the token is kept exactly.
 */
import { BITRIX24_WEBHOOK_PATTERN } from "./connector.js";

export interface CapturedWebhook {
  /** False when the message had other text: the core deleted it whole, and the person must send that text again. */
  readonly aloneInMessage: boolean;
  readonly host: string;
  readonly token: string;
  readonly userId: number;
}

export function parseWebhook(text: string): CapturedWebhook | null {
  const match = BITRIX24_WEBHOOK_PATTERN.exec(text);
  if (match === null) return null;
  const [address, host, user, token] = match as unknown as [string, string, string, string];
  const before = text.slice(0, match.index);
  // The address is shown with a closing slash; a method name after it is other text.
  const after = text.slice(match.index + address.length).replace(/^\//u, "");
  return {
    aloneInMessage: before.trim() === "" && after.trim() === "",
    host: host.toLowerCase(),
    token,
    userId: Number(user),
  };
}
