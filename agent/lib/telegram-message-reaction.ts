/**
 * Telegram current-message reaction delivery.
 *
 * Exports:
 * - `TelegramMessageReactionEmoji`: one model-selected emoji grapheme.
 * - `TelegramMessageReactionResult`: applied, refused by the chat, or given up on.
 * - `isTelegramMessageReactionEmoji`: strict single-emoji reaction directive guard.
 * - `setTelegramMessageReaction`: confirmed Bot API reaction on a verified inbound message.
 *
 * Key construct:
 * - Setting the same reaction again changes nothing in the chat, so unlike a message it is repeated
 *   when the connection breaks, Telegram has a server error or asks to wait a little. One that still
 *   does not go is logged and the turn stays answered: nobody is told that an emoji is missing.
 */
import type { TelegramHandle } from "../runtime/telegram/channel-types.js";

import { setTimeout as sleep } from "node:timers/promises";

import {
  TELEGRAM_REACTION_ATTEMPT_TIMEOUT_MS,
  TELEGRAM_REACTION_MAX_PAUSE_MS,
  TELEGRAM_REACTION_REPEAT_PAUSES_MS,
} from "../config.js";
import { AppError } from "./app-error.js";
import { errorCauseFields, isTelegramTransportFailure } from "./error-cause.js";

const EMOJI_GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const EXTENDED_PICTOGRAPHIC_PATTERN = /\p{Extended_Pictographic}/u;
const KEYCAP_EMOJI_PATTERN = /^[#*0-9]\uFE0F?\u20E3$/u;
const REGIONAL_FLAG_PATTERN = /^\p{Regional_Indicator}{2}$/u;
const TELEGRAM_MESSAGE_ID_PATTERN = /^[1-9]\d*$/u;
const TELEGRAM_REACTION_DECLINED_STATUSES = new Set([400, 403]);
const TELEGRAM_RATE_LIMIT_STATUS = 429;
const TELEGRAM_SERVER_ERROR_STATUS = 500;

export type TelegramMessageReactionResult = "applied" | "failed" | "unavailable";

export type TelegramMessageReactionEmoji = string;

export function isTelegramMessageReactionEmoji(
  value: string,
): value is TelegramMessageReactionEmoji {
  const graphemes = Array.from(EMOJI_GRAPHEME_SEGMENTER.segment(value));
  return graphemes.length === 1 && graphemes[0]?.segment === value &&
    (EXTENDED_PICTOGRAPHIC_PATTERN.test(value) || KEYCAP_EMOJI_PATTERN.test(value) ||
      REGIONAL_FLAG_PATTERN.test(value));
}

interface ReactionAnswer {
  readonly body: { description?: unknown; ok?: unknown; parameters?: { retry_after?: unknown }; result?: unknown } | null;
  readonly status: number;
}

/** How long to wait before the next attempt, or null when another one would not help. */
function repeatPause(outcome: ReactionAnswer | Error, attempt: number): number | null {
  const pause = TELEGRAM_REACTION_REPEAT_PAUSES_MS[attempt - 1];
  if (pause === undefined) return null;
  if (outcome instanceof Error || outcome.status >= TELEGRAM_SERVER_ERROR_STATUS) return pause;
  if (outcome.status !== TELEGRAM_RATE_LIMIT_STATUS) return null;
  const asked = outcome.body?.parameters?.retry_after;
  if (typeof asked !== "number") return null;
  return asked * 1_000 <= TELEGRAM_REACTION_MAX_PAUSE_MS ? asked * 1_000 : null;
}

export async function setTelegramMessageReaction(
  telegram: Pick<TelegramHandle, "chatId" | "request">,
  messageId: string,
  emoji: TelegramMessageReactionEmoji,
): Promise<TelegramMessageReactionResult> {
  if (!TELEGRAM_MESSAGE_ID_PATTERN.test(messageId) || !Number.isSafeInteger(Number(messageId))) {
    throw new AppError(
      "AGENT_TELEGRAM_REACTION_TARGET_INVALID",
      "Telegram передал некорректное сообщение для реакции",
    );
  }

  for (let attempt = 1; ; attempt += 1) {
    let outcome: ReactionAnswer | Error;
    try {
      // The exact channel context and verified inbound message are the only reaction target.
      const response = await telegram.request("setMessageReaction", {
        chat_id: telegram.chatId,
        is_big: false,
        message_id: Number(messageId),
        reaction: [{ emoji, type: "emoji" }],
      }, { signal: AbortSignal.timeout(TELEGRAM_REACTION_ATTEMPT_TIMEOUT_MS) });
      outcome = { body: response.body as ReactionAnswer["body"], status: response.status };
      if (response.ok && outcome.body?.ok === true && outcome.body.result === true) return "applied";
    } catch (error) {
      // Only a broken connection is Telegram's; anything else is a fault of the code or a closed group.
      if (!(error instanceof Error) || !isTelegramTransportFailure(error)) throw error;
      outcome = error;
    }

    // Disabled or restricted chat reactions are an expected presentation limitation, not a failure.
    // The refused emoji and the provider description are what separate an unsupported symbol from a
    // chat that forbids reactions outright; without them both look identical in the journal.
    if (!(outcome instanceof Error) && outcome.body?.ok === false && TELEGRAM_REACTION_DECLINED_STATUSES.has(outcome.status)) {
      console.error(JSON.stringify({ code: "AGENT_TELEGRAM_REACTION_UNAVAILABLE", ...reactionFailureFields(outcome, emoji) }));
      return "unavailable";
    }

    const pause = repeatPause(outcome, attempt);
    if (pause === null) {
      console.error(JSON.stringify({ attempts: attempt, code: "AGENT_TELEGRAM_REACTION_DELIVERY_FAILED", ...reactionFailureFields(outcome, emoji) }));
      return "failed";
    }
    console.warn(JSON.stringify({ attempt, code: "AGENT_TELEGRAM_REACTION_REPEATED", ...reactionFailureFields(outcome, emoji) }));
    await sleep(pause);
  }
}

function reactionFailureFields(outcome: ReactionAnswer | Error, emoji: string): Record<string, unknown> {
  if (outcome instanceof Error) return { emoji, method: "setMessageReaction", ...errorCauseFields(outcome) };
  return {
    emoji,
    method: "setMessageReaction",
    providerDescription: typeof outcome.body?.description === "string" ? outcome.body.description : null,
    providerStatus: outcome.status,
  };
}
