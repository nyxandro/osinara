/**
 * The reaction of a finished Telegram turn: the whole answer, or an addition to its text.
 *
 * Export:
 * - `setTelegramTurnReaction`: sets it on the person's message.
 *
 * Key construct:
 * - Beside a text the answer has already been delivered, so the reaction is decoration: with no message
 *   to attach to it is skipped, and nothing that happens to it can fail the turn.
 */
import type { TelegramEventContext, TelegramTurnContext } from "../runtime/telegram/channel-types.js";

import { isScheduledSession } from "./agent-schedules/scheduled-session.js";
import { AppError } from "./app-error.js";
import { isConversationWakeupTurn } from "./conversation-wakeups/conversation-wakeup-events.js";
import { errorCauseFields } from "./error-cause.js";
import { REPLY_BUTTON_MESSAGE_ATTRIBUTE } from "./reply-buttons/reply-button-contract.js";
import { setTelegramMessageReaction, type TelegramMessageReactionEmoji } from "./telegram-message-reaction.js";
import { logTelegramSilentTurn } from "./telegram-silent-turn.js";

export async function setTelegramTurnReaction(input: {
  /** The turn's text has been delivered; the reaction only accompanies it. */
  readonly besideText: boolean;
  readonly channel: Pick<TelegramEventContext, "telegram">;
  readonly ctx: TelegramTurnContext;
  readonly emoji: TelegramMessageReactionEmoji;
}): Promise<void> {
  const { besideText, ctx } = input;
  const current = ctx.session.auth.current;
  if (isConversationWakeupTurn(ctx)) {
    // A wake-up answers no message, so a reaction has nothing to attach to and is not sent.
    if (!besideText) logTelegramSilentTurn({ auth: current, agentSessionId: ctx.session.id, agentTurnId: ctx.session.turn.id });
    return;
  }
  // A tapped reply button stands for a message Telegram never saw: the reaction goes to the
  // message whose button was tapped.
  const tappedUnder = current?.attributes[REPLY_BUTTON_MESSAGE_ATTRIBUTE];
  const messageId = typeof tappedUnder === "string" ? tappedUnder : current?.attributes.telegramMessageId;
  if (isScheduledSession(ctx) || typeof messageId !== "string") {
    if (besideText) return;
    throw new AppError(
      "AGENT_TELEGRAM_REACTION_TARGET_MISSING",
      "Не удалось определить сообщение для реакции. Отправьте обращение ещё раз",
    );
  }
  try {
    await setTelegramMessageReaction(input.channel.telegram, messageId, input.emoji);
  } catch (error) {
    if (!besideText) throw error;
    console.error(JSON.stringify({
      agentTurnId: ctx.session.turn.id, code: "AGENT_TELEGRAM_REACTION_DELIVERY_FAILED", ...errorCauseFields(error),
    }));
  }
}
