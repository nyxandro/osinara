/**
 * The person's word in the chat that their message got no answer (#561).
 *
 * Export:
 * - `noticeFailedTurn`: sends the notice once to the chat the person wrote in, or nothing.
 *
 * Before this, a person whose turn failed — six of nine failures in thirty days were the model being out of
 * reach — got nothing, while the owner got a failure notice. The notice goes only for a turn a person's
 * Telegram message started: a scenario, a wake-up and a background task's event have their own ends, and a
 * turn closed for lost access must not speak. An open group, where strangers read, hears nothing of a
 * failure: the owner's private failure notice is all there is (the owner's decision, 23.12.2026). The owner's
 * own private chat gets none either: the owner's failure notice already says it there — except after a failure
 * that ends the conversation, which that notice does not say: the next message starts a new one (#615). It
 * travels as the turn's final message, through the outbox, so a replayed failure never sends it twice and a
 * turn whose answer had started going gets none.
 */
import type { TelegramEventContext, TelegramTurnContext } from "../runtime/telegram/channel-types.js";

import { isOpenGroupChat } from "./open-group.js";
import { failureEndsConversation } from "./sessions/session-policy.js";
import { deliverTelegramFinalOutput } from "./telegram-final-delivery.js";
import { telegramFinalDeliveryRepository } from "./telegram-final-delivery-repository.js";
import { postTelegramPresentationChunk } from "./telegram-presentation-post.js";
import { telegramTurnReplyParameters } from "./telegram-reply.js";

const ACCESS_REVOKED = "AGENT_TURN_ACCESS_REVOKED";

function noticeText(code: string, actedBeforeFailure: boolean): string {
  // An action may have landed before the failure: repeating the request blindly could do it twice.
  const acted = "Часть действий могла выполниться — проверьте результат, прежде чем повторять.";
  if (failureEndsConversation(code)) {
    const repeat = actedBeforeFailure ? acted : "Повторите, пожалуйста, последнюю просьбу.";
    return "Не получилось ответить на это сообщение: разговор в этом чате стал слишком длинным, и продолжить его не получается. "
      + "Начинаю новый разговор: прошлые сообщения я больше не вижу, но всё, что сохранено в памяти, помню. "
      // The conversation's wake-ups and monitors move into the new one with its first message (#618).
      + "Дела и проверки, которые я веду, продолжатся в новом разговоре; напоминания и сценарии тоже остаются. "
      + `${repeat} Код: ${code}`;
  }
  const next = actedBeforeFailure ? acted : "Попробуйте написать ещё раз чуть позже.";
  return `Не получилось ответить на это сообщение: сбой на моей стороне. ${next} Код: ${code}`;
}

function wanted(ctx: TelegramTurnContext, telegramChatId: string, code: string): boolean {
  if (isOpenGroupChat(ctx.session.auth, telegramChatId)) return false;
  const attributes = ctx.session.auth.current?.attributes;
  if (typeof attributes?.osinaraTelegramUpdateId !== "string" || code === ACCESS_REVOKED) return false;
  return failureEndsConversation(code) || !(attributes.role === "owner" && attributes.telegramChatType === "private");
}

export async function noticeFailedTurn(input: {
  readonly applicationSessionId: string;
  readonly channel: TelegramEventContext;
  readonly code: string;
  readonly ctx: TelegramTurnContext;
}): Promise<void> {
  if (!wanted(input.ctx, input.channel.telegram.chatId, input.code)) return;
  try {
    // A turn whose own answer began going out (and failed on the way) gets no second message.
    if (await telegramFinalDeliveryRepository.hasDelivery(input.ctx.session.id, input.ctx.session.turn.id)) return;
    const text = noticeText(input.code, await telegramFinalDeliveryRepository.startedAnyCall(input.ctx.session.turn.id));
    const replyParameters = telegramTurnReplyParameters(input.channel.state, input.ctx);
    await deliverTelegramFinalOutput({
      agentSessionId: input.ctx.session.id,
      agentTurnId: input.ctx.session.turn.id,
      answer: { files: null, markdown: text, problems: [], source: null },
      applicationSessionId: input.applicationSessionId,
      deliveryIdentity: { failureNotice: input.code, replyParameters: replyParameters ?? null },
      replyButtons: false,
      sendChunk: async (chunk, ordinal) => await postTelegramPresentationChunk(
        chunk, input.channel, ordinal === 0 ? replyParameters : undefined,
      ),
    });
  } catch (error) {
    console.error(JSON.stringify({
      code: "AGENT_TURN_FAILURE_NOTICE_FAILED",
      error: error instanceof Error ? error.message : String(error),
      failureCode: input.code,
      turnId: input.ctx.session.turn.id,
    }));
  }
}
