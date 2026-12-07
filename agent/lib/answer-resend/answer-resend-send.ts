/**
 * Sending a kept answer again, for a person's press (#589).
 *
 * Exports:
 * - `AnswerResendResult`: the answer went, Telegram refused it, the send was unclear again, or the
 *   resend failed inside the application.
 * - `createAnswerResender`: the resend over a sender and the receipts.
 * - `hasAnswerResendAccess`: whether the bot may still answer in this chat, by the database as it is now.
 * - `productionAnswerResendDependencies`: what the press handler runs with in production.
 *
 * Key constructs:
 * - The answer goes through the same delivery as the turn's own (`telegram-answer-delivery.ts`): the same
 *   files, read again with the turn's rights; the same buttons; a reply to the same message.
 * - A resend never keeps a new offer: an unclear send leaves the existing offer to the person.
 * - The conversation session may be gone by now (a scenario's lives a day): the answer still goes,
 *   only the links that need the session are left out.
 */
import type { TelegramEventContext } from "../../runtime/telegram/channel-types.js";
import type { TelegramChat, TelegramUser } from "../../runtime/telegram/inbound.js";
import { buildTelegramHandle } from "../../runtime/telegram/handle.js";

import { isAppError } from "../app-error.js";
import { database } from "../database.js";
import { errorCauseFields, isTelegramTransportFailure } from "../error-cause.js";
import { evaluateConversationAccess } from "../family-access.js";
import { recordProactiveDelivery } from "../proactive-deliveries/proactive-delivery-repository.js";
import { registerTelegramMessageRoutes } from "../sessions/session-context.js";
import {
  planChannelState,
  planReplyButtons,
  recordTelegramAnswerDelivered,
  sendTelegramAnswer,
  type TelegramAnswerPlan,
} from "../telegram-answer-delivery.js";
import { stripTelegramAsideDirectives } from "../telegram-authored-split.js";
import { telegramRepository } from "../telegram-repository.js";
import { isTelegramRichMessageRefusal } from "../telegram-rich-messages.js";
import { answerResendRepository } from "./answer-resend-repository.js";
import { answerResendBotToken, answerResendTelegram } from "./answer-resend-telegram.js";

export type AnswerResendResult = { readonly status: "failed" | "refused" | "resent" | "unclear" };

// A message Telegram refused for good, plain or formatted: a bad request, or a chat the bot may not write to.
const REFUSAL_CODES = new Set(["AGENT_TELEGRAM_MESSAGE_DELIVERY_FAILED", "AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED"]);
const REFUSAL_STATUSES = new Set([400, 403]);

interface ResenderDependencies {
  /** The conversation session's id while it still exists, else null. */
  readonly liveSession: (applicationSessionId: string) => Promise<string | null>;
  readonly channelFor: (plan: TelegramAnswerPlan) => TelegramEventContext;
}

export function createAnswerResender(dependencies: ResenderDependencies) {
  return async function resendAnswer(plan: TelegramAnswerPlan, deliveryTurnId: string): Promise<AnswerResendResult> {
    const context = { agentTurnId: plan.agentTurnId, deliveryTurnId };
    let sessionId: string | null;
    let sent;
    const replyButtons = planReplyButtons(plan);
    try {
      sessionId = await dependencies.liveSession(plan.applicationSessionId);
      sent = await sendTelegramAnswer({
        applicationSessionId: sessionId,
        channel: dependencies.channelFor(plan),
        deliveryTurnId,
        keepForResend: false,
        plan,
        replyButtons,
      });
    } catch (error) {
      if (isTelegramAnswerRefusal(error)) {
        console.warn(JSON.stringify({ code: "AGENT_ANSWER_RESEND_REFUSED", ...context, ...errorCauseFields(error) }));
        return { status: "refused" };
      }
      if (isTelegramTransportFailure(error) || (isAppError(error) && error.code === "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS")) {
        console.warn(JSON.stringify({ code: "AGENT_ANSWER_RESEND_UNCLEAR", ...context, ...errorCauseFields(error) }));
        return { status: "unclear" };
      }
      console.error(JSON.stringify({ code: "AGENT_ANSWER_RESEND_FAILED", ...context, ...errorCauseFields(error) }));
      return { status: "failed" };
    }
    try {
      await recordTelegramAnswerDelivered({
        applicationSessionId: sessionId,
        plan,
        recordScheduled: async (scheduled, firstMessageId, deliveredAt) => {
          // The run was closed as done when the answer broke; only its receipt is new.
          await recordProactiveDelivery(database(), {
            content: stripTelegramAsideDirectives(plan.message),
            deliveredAt,
            familyId: scheduled.familyId,
            groupId: scheduled.groupId,
            messageThreadId: scheduled.messageThreadId,
            ownerUserId: scheduled.ownerUserId,
            scheduledFor: new Date(scheduled.scheduledFor),
            scope: scheduled.scope,
            sourceId: scheduled.runId,
            sourceKind: "agent_schedule",
            telegramChatId: scheduled.telegramChatId,
            telegramMessageId: firstMessageId,
            title: scheduled.title,
          });
        },
        registerRoutes: async (messageIds) => {
          if (sessionId === null) {
            console.info(JSON.stringify({ code: "AGENT_ANSWER_RESEND_SESSION_GONE", ...context }));
            return;
          }
          await registerTelegramMessageRoutes({
            applicationSessionId: sessionId,
            chatId: plan.target.chatId,
            messageIds,
            ...(plan.routeMessageThreadId === null ? {} : { messageThreadId: plan.routeMessageThreadId }),
          });
        },
        replyButtons,
        sent,
      });
    } catch (error) {
      // The answer reached the chat; only its links to the conversation are missing.
      console.error(JSON.stringify({ code: "AGENT_ANSWER_RESEND_RECEIPT_FAILED", ...context, ...errorCauseFields(error) }));
    }
    return { status: "resent" };
  };
}

/** Telegram refused the message itself, so the same answer would be refused again. */
function isTelegramAnswerRefusal(error: unknown): boolean {
  if (isTelegramRichMessageRefusal(error)) return true;
  return isAppError(error) && REFUSAL_CODES.has(error.code) && REFUSAL_STATUSES.has(Number(error.details?.providerStatus));
}

/**
 * Whether the bot may still answer here with the rights the answer was made with, by the database as it
 * is now. The files are read again with the turn's rights, so those rights must still be the chat's:
 * in a private chat its person, family and role; in a group, the same connected group of the same
 * family and kind. Anything changed since — the answer is not sent.
 */
export async function hasAnswerResendAccess(plan: TelegramAnswerPlan, presser: TelegramUser, chat: TelegramChat): Promise<boolean> {
  const rights = plan.workspace;
  if (chat.type === "private") {
    if (presser.id !== chat.id) return false;
    const identity = await telegramRepository.findIdentity(presser.id);
    const allowed = evaluateConversationAccess({
      actorKind: "telegram_user",
      chat: { id: chat.id, type: chat.type },
      identity,
      registeredGroup: null,
    }).allowed;
    if (!allowed || identity === null) return false;
    return rights === null ||
      (rights.userId === identity.userId && rights.familyId === identity.familyId && rights.role === identity.role);
  }
  // In a group anyone may ask: the answer goes to the chat it was written for, while the bot still works there.
  if (chat.type !== "group" && chat.type !== "supergroup") return false;
  const group = await telegramRepository.findGroup(chat.id, chat.type);
  if (group === null) return false;
  return rights === null ||
    (rights.groupId === group.groupId && rights.familyId === group.familyId && rights.groupType === group.type);
}

async function liveSession(applicationSessionId: string): Promise<string | null> {
  const found = await database().query("SELECT 1 FROM conversation_sessions WHERE id = $1", [applicationSessionId]);
  return (found.rowCount ?? 0) > 0 ? applicationSessionId : null;
}

/** The plan's chat outside its turn; the state is the plan's copy and is never saved. */
function channelFor(plan: TelegramAnswerPlan): TelegramEventContext {
  const state = planChannelState(plan);
  return {
    state,
    telegram: buildTelegramHandle({
      state,
      transport: { ...(plan.target.botUsername === null ? {} : { botUsername: plan.target.botUsername }), credentials: { botToken: answerResendBotToken() } },
    }),
  };
}

export const productionAnswerResendDependencies = {
  hasAccess: hasAnswerResendAccess,
  repository: answerResendRepository,
  resend: createAnswerResender({ channelFor, liveSession }),
  telegram: answerResendTelegram,
};
