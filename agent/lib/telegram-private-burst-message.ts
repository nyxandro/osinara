/**
 * One private-chat burst as one model-facing message.
 *
 * Exports:
 * - `TelegramBurstCandidate`: a pending update of the chat queue with what a running turn saw of it.
 * - `selectTelegramBurstMembers`: the followers that join a head, in order.
 * - `combineTelegramBurst`: the head and its followers as one Telegram message.
 *
 * Key constructs:
 * - A burst is answered as one request: every part is the current message, so the model may act on
 *   and remember any of them, exactly like the photos of one album.
 * - Only plain messages join. A voice note needs its own transcription, an album is already one
 *   message, a command acts alone, a reply to the bot may answer a pending confirmation, and a
 *   message a running turn already saw carries its own notice. Each of them stays a turn of its own.
 * - A burst has one reply target, the head's, so a follower that answers a message does not join:
 *   what it answers would be lost (#634).
 * - The followers stop at the first message that cannot join, so the chat's order is kept.
 */
import {
  parseTelegramUpdate,
  type TelegramMessage,
  type TelegramUpdate,
} from "../runtime/telegram/inbound.js";

import { TELEGRAM_MAX_ATTACHMENTS_PER_MESSAGE } from "../config.js";
import { AppError } from "./app-error.js";
import type { TelegramWorkspaceAttachment } from "./attachments/telegram-workspace-attachments.js";
import type { TelegramPrivateBurstPolicy } from "./telegram-ingress-contract.js";
import { TELEGRAM_DESCRIBED_FIELDS } from "./telegram-content/telegram-content-description.js";
import { telegramDisplayText, telegramInboundText } from "./telegram-group-message-storage.js";
import { isSpokenTelegramMessage, isTelegramSlashCommand } from "./telegram-message-policy.js";
import { escapeUntrustedContextJson } from "./untrusted-context-json.js";

export interface TelegramBurstCandidate {
  /** Whether a running turn of this chat already saw this message with a tool result. */
  delivered: boolean;
  payload: Record<string, unknown>;
  updateId: string;
}

const PART_SEPARATOR = "\n\n";

function burstMessage(candidate: TelegramBurstCandidate): TelegramMessage | null {
  if (candidate.delivered) return null;
  const update = parseTelegramUpdate(candidate.payload);
  if (update?.kind !== "message") return null;
  const message = update.message;
  const raw = message.raw;
  if (message.chat.type !== "private" || isSpokenTelegramMessage(message) || raw.media_group_id !== undefined) return null;
  if (message.replyToMessage?.from?.isBot === true) return null;
  // A place, a sticker or a poll joins a burst like a line of text; a command still stands alone.
  if (!telegramDisplayText(message) && message.attachments.length === 0) return null;
  if (isTelegramSlashCommand(telegramInboundText(message))) return null;
  return message;
}

function partText(message: TelegramMessage): string {
  return telegramDisplayText(message);
}

export function selectTelegramBurstMembers(
  head: TelegramBurstCandidate,
  followers: readonly TelegramBurstCandidate[],
  limits: Pick<TelegramPrivateBurstPolicy, "maxCharacters" | "maxMessages">,
): string[] {
  const leader = burstMessage(head);
  if (!leader) return [];
  const texts = [partText(leader)];
  let attachments = leader.attachments.length;
  const members: string[] = [];
  for (const follower of followers) {
    if (members.length + 1 >= limits.maxMessages) break;
    const message = burstMessage(follower);
    if (!message || message.replyToMessage !== undefined) break;
    const nextTexts = [...texts, partText(message)];
    const nextAttachments = attachments + message.attachments.length;
    // Measured as the model receives it: escaped markup can take several times its raw length.
    if (escapeUntrustedContextJson(nextTexts.filter(Boolean).join(PART_SEPARATOR)).length > limits.maxCharacters ||
      nextAttachments > TELEGRAM_MAX_ATTACHMENTS_PER_MESSAGE) break;
    texts.push(partText(message));
    attachments = nextAttachments;
    members.push(follower.updateId);
  }
  return members;
}

export function combineTelegramBurst(payloads: readonly Record<string, unknown>[]): TelegramUpdate {
  const messages = payloads.map((payload) => {
    const update = parseTelegramUpdate(payload);
    if (update?.kind !== "message") {
      throw new AppError(
        "AGENT_TELEGRAM_BURST_INVALID",
        "Не удалось собрать несколько сообщений подряд в одно. Отправьте их ещё раз",
      );
    }
    return update.message;
  });
  const head = messages[0];
  if (!head) {
    throw new AppError("AGENT_TELEGRAM_BURST_INVALID", "Не удалось собрать несколько сообщений подряд в одно. Отправьте их ещё раз");
  }
  // The head stays the real anchor: its id, chat, sender and reply target, never invented metadata.
  // Its rich text, forward note and description are already a part of the combined text and must
  // not be read a second time.
  const raw = Object.fromEntries(Object.entries(head.raw)
    .filter(([field]) => field !== "rich_message" && !TELEGRAM_DESCRIBED_FIELDS.includes(field)));
  return {
    kind: "message",
    message: {
      ...head,
      raw,
      attachments: messages.flatMap((message) => message.attachments.map((attachment): TelegramWorkspaceAttachment => ({
        ...attachment,
        telegramMessageId: message.messageId,
      }))),
      caption: "",
      text: messages.map(partText).filter(Boolean).join(PART_SEPARATOR),
    },
  };
}
