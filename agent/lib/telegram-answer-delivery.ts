/**
 * The delivery of one final answer of a Telegram turn: from the plan, through the outbox barrier, to the
 * receipts that make the delivered answer part of its conversation.
 *
 * Exports:
 * - `TelegramAnswerPlan`: everything the delivery needs, as plain data, built once from the live turn.
 *   A resend of a broken answer (#589) reads the same plan back from its offer.
 * - `telegramAnswerPlan`: the plan of a live turn's final answer.
 * - `planReplyButtons`: the answer's buttons from the plan, for a delivery that has no live turn.
 * - `sendTelegramAnswer`: files laid out, the answer sent behind the barrier under a given key.
 * - `recordTelegramAnswerDelivered`: buttons activated, the scenario's receipt, the conversation
 *   journal and the message routes, once Telegram confirmed the answer.
 * - `deliverTelegramTurnAnswer`: the live turn's whole delivery, a scenario's failed send recorded. A send
 *   that broke in the network keeps the plan for a resend a person asks for, and the turn goes on. An open
 *   group gets no notice of a failure: the broken message goes once more by itself, and a second break
 *   fails the turn, which the owner hears privately.
 * - `TELEGRAM_ANSWER_PLAN_VERSION`: the shape of a kept plan; a resend refuses any other.
 *
 * Key construct:
 * - One owner for how an answer goes out, so an answer sent again by a person's press behaves like the
 *   first: the same files, buttons, reply anchor, journal entry and routes.
 * - A message whose connection broke may have arrived, so sending it again may double it. In a private
 *   chat and the family's group a person decides; in an open group the owner preferred a rare double to a
 *   failure strangers read (23.12.2026).
 */
import { setTimeout as sleep } from "node:timers/promises";

import type { TelegramChannelState, TelegramEventContext, TelegramTurnContext } from "../runtime/telegram/channel-types.js";
import type { TelegramChatType } from "../runtime/telegram/inbound.js";

import { agentScheduleDispatchRepository } from "./agent-schedules/agent-schedule-dispatch-repository.js";
import { isScheduledSession, type ScheduledDeliveryMetadata } from "./agent-schedules/scheduled-session.js";
import { answerWorkspaceAuthorization, prepareTelegramAnswerFiles } from "./answer-files/telegram-answer-files.js";
import { TELEGRAM_OPEN_GROUP_REPEAT_PAUSE_MS } from "../config.js";
import { AppError, isAppError } from "./app-error.js";
import { conversationTimelineRepository } from "./conversation-timeline-repository.js";
import { errorCauseFields, isTelegramTransportFailure } from "./error-cause.js";
import { withGroupMessageLinks } from "./message-links/answer-messages.js";
import { REMINDER_OFFERS_ATTRIBUTE } from "./reminder-offers/reminder-offer.js";
import type { ReplyButtonRows } from "./reply-buttons/reply-button-contract.js";
import { turnReplyButtons, type TurnReplyButtons } from "./reply-buttons/reply-button-delivery.js";
import { asidePauseMilliseconds } from "./telegram-aside-pacing.js";
import { stripTelegramAsideDirectives } from "./telegram-authored-split.js";
import {
  deliverTelegramFinalOutput,
  TelegramFinalDeliveryOffered,
  type TelegramAnswerResendOfferDraft,
} from "./telegram-final-delivery.js";
import { telegramGroupJournalRepository } from "./telegram-group-journal-repository.js";
import { postTelegramPresentationChunk } from "./telegram-presentation-post.js";
import type { TelegramReplyParameters } from "./telegram-reply.js";
import type { SentTelegramMessage } from "./telegram-rich-messages.js";
import type { WorkspaceAuthorization } from "./workspaces/workspace-repository.js";

/** Raised when the plan's fields change meaning, so a resend never reads an older plan wrong. */
export const TELEGRAM_ANSWER_PLAN_VERSION = 1;

/** What the person's answer buttons are bound to, read by `replyButtonTarget`. */
const REPLY_BUTTON_ATTRIBUTES = ["groupType", REMINDER_OFFERS_ATTRIBUTE, "telegramChatId", "telegramChatType", "telegramForumTopicId", "telegramUserId"] as const;

export interface TelegramAnswerPlan {
  readonly agentSessionId: string;
  readonly agentTurnId: string;
  readonly applicationSessionId: string;
  readonly finishReason: string;
  readonly journal: {
    readonly conversationId: string | null;
    readonly forumTopicId: string | null;
    readonly groupId: string | null;
    readonly replyToEntryId: string | null;
  };
  /** The answer as the model wrote it: aside directives kept, button markup taken out. */
  readonly message: string;
  /** The verified person the answer's buttons are for, as `replyButtonTarget` reads them. */
  readonly replyButtonAttributes: Readonly<Record<string, string>> | null;
  /** The buttons the model wrote; null when it wrote none or its markup was refused. */
  readonly replyButtonRows: ReplyButtonRows | null;
  /** The person's message the answer replies to; null for a standalone answer and a scenario. */
  readonly replyParameters: TelegramReplyParameters | null;
  /**
   * The topic a reply to the delivered answer is routed by: the chat's topic, or the verified one of
   * the turn when the chat state has none, as `registerTelegramDeliveredMessageRoutes` reads them.
   */
  readonly routeMessageThreadId: number | null;
  readonly scheduled: ScheduledDeliveryMetadata | null;
  readonly scheduledSession: boolean;
  readonly target: {
    readonly botUsername: string | null;
    readonly chatId: string;
    readonly chatType: TelegramChatType | null;
    readonly messageThreadId: number | null;
  };
  /** The chat's workspace rights the answer's files are read with; null where it has none. */
  readonly workspace: WorkspaceAuthorization | null;
}

function verifiedThreadId(attributes: Readonly<Record<string, unknown>> | undefined): number | null {
  const raw = stringAttribute(attributes, "telegramMessageThreadId");
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function stringAttribute(attributes: Readonly<Record<string, unknown>> | undefined, name: string): string | null {
  const value = attributes?.[name];
  return typeof value === "string" ? value : null;
}

export function telegramAnswerPlan(input: {
  readonly applicationSessionId: string;
  readonly channel: TelegramEventContext;
  readonly ctx: TelegramTurnContext;
  readonly finishReason: string;
  readonly message: string;
  readonly replyButtonRows: ReplyButtonRows | null;
  readonly replyParameters: TelegramReplyParameters | undefined;
  /** The journal record the answer goes under when the model chose it; the triggering one otherwise. */
  readonly replyToEntryId?: string;
  readonly scheduled: ScheduledDeliveryMetadata | null;
}): TelegramAnswerPlan {
  const attributes = input.ctx.session.auth.current?.attributes;
  const replyButtonAttributes: Record<string, string> = {};
  for (const name of REPLY_BUTTON_ATTRIBUTES) {
    const value = stringAttribute(attributes, name);
    if (value !== null) replyButtonAttributes[name] = value;
  }
  return {
    agentSessionId: input.ctx.session.id,
    agentTurnId: input.ctx.session.turn.id,
    applicationSessionId: input.applicationSessionId,
    finishReason: input.finishReason,
    journal: {
      conversationId: stringAttribute(attributes, "telegramConversationId"),
      forumTopicId: input.scheduled?.forumTopicId ?? stringAttribute(attributes, "telegramForumTopicId"),
      groupId: input.scheduled?.groupId ?? stringAttribute(attributes, "groupId"),
      replyToEntryId: input.replyToEntryId ?? stringAttribute(attributes, "telegramTimelineEntryId"),
    },
    message: input.message,
    replyButtonAttributes: Object.keys(replyButtonAttributes).length === 0 ? null : replyButtonAttributes,
    replyButtonRows: input.replyButtonRows,
    replyParameters: input.replyParameters ?? null,
    routeMessageThreadId: input.channel.state.messageThreadId ?? verifiedThreadId(attributes),
    scheduled: input.scheduled,
    scheduledSession: isScheduledSession(input.ctx),
    target: {
      botUsername: input.channel.state.botUsername ?? null,
      chatId: input.channel.telegram.chatId,
      chatType: input.channel.state.chatType,
      messageThreadId: input.channel.state.messageThreadId,
    },
    workspace: answerWorkspaceAuthorization(input.ctx.session),
  };
}

/** The answer's buttons from its plan, for a delivery outside the turn that wrote them. */
export function planReplyButtons(plan: TelegramAnswerPlan): TurnReplyButtons | null {
  return turnReplyButtons({
    agentSessionId: plan.agentSessionId,
    agentTurnId: plan.agentTurnId,
    attributes: plan.replyButtonAttributes ?? undefined,
    found: plan.replyButtonRows === null ? undefined : { error: null, rows: plan.replyButtonRows },
    telegramChatId: plan.target.chatId,
  });
}

/** A channel context bound to the plan's chat, for a delivery outside its turn; its state is never saved. */
export function planChannelState(plan: TelegramAnswerPlan): TelegramChannelState {
  return {
    botUsername: plan.target.botUsername,
    chatId: plan.target.chatId,
    chatType: plan.target.chatType,
    conversationId: null,
    messageThreadId: plan.target.messageThreadId,
  };
}

function resendOfferDraft(plan: TelegramAnswerPlan): TelegramAnswerResendOfferDraft {
  return {
    deliveryInput: plan,
    formatVersion: TELEGRAM_ANSWER_PLAN_VERSION,
    messageThreadId: plan.target.messageThreadId === null ? null : String(plan.target.messageThreadId),
    telegramChatId: plan.target.chatId,
  };
}

// Telegram names a request it cannot accept so: the same message was not accepted before either.
const TELEGRAM_BAD_REQUEST_STATUS = 400;

/**
 * Sends one message of an answer, and once more when the connection broke under it. The first send may
 * have arrived, so whatever stops the second one leaves the outcome unknown, unless Telegram refused the
 * message itself.
 */
async function sendWithOneRepeat(agentTurnId: string, send: () => Promise<SentTelegramMessage>): Promise<SentTelegramMessage> {
  try {
    return await send();
  } catch (error) {
    if (!isTelegramTransportFailure(error)) throw error;
    console.warn(JSON.stringify({ agentTurnId, code: "AGENT_TELEGRAM_ANSWER_REPEATED", ...errorCauseFields(error) }));
  }
  await sleep(TELEGRAM_OPEN_GROUP_REPEAT_PAUSE_MS);
  try {
    return await send();
  } catch (error) {
    if (isAppError(error) && error.details?.providerStatus === TELEGRAM_BAD_REQUEST_STATUS) throw error;
    throw new AppError(
      "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS",
      "Связь с Telegram оборвалась при отправке ответа в группу, повторная отправка тоже не прошла. Ответ мог не дойти",
      { cause: error },
    );
  }
}

/**
 * Lays out the answer's files with the plan's rights and sends it behind the outbox barrier under
 * `deliveryTurnId`: the turn's own id, or a resend's own key.
 */
export async function sendTelegramAnswer(input: {
  /** The conversation session the delivery belongs to; null when a resend outlived it. */
  readonly applicationSessionId: string | null;
  readonly channel: TelegramEventContext;
  readonly deliveryTurnId: string;
  /**
   * What a break in the network under a message does: `offer` keeps the answer for a resend a person asks
   * for, `repeat` sends that message once more, `fail` ends the delivery, as for a resend's own attempt.
   */
  readonly onBrokenSend: "fail" | "offer" | "repeat";
  readonly plan: TelegramAnswerPlan;
  readonly replyButtons: TurnReplyButtons | null;
}): Promise<SentTelegramMessage[]> {
  const { channel, plan, replyButtons } = input;
  const durableText = stripTelegramAsideDirectives(plan.message);
  const replyParameters = plan.replyParameters ?? undefined;
  // Files the answer shows are read with the chat's rights and go inside its rich message. The plan
  // and the journal keep the record numbers of linked messages; only the sent text has addresses.
  const answer = await prepareTelegramAnswerFiles({
    agentTurnId: plan.agentTurnId,
    markdown: await withGroupMessageLinks({
      groupId: plan.journal.groupId,
      markdown: plan.scheduledSession ? durableText : plan.message,
      telegramChatId: plan.target.chatId,
      turnId: plan.agentTurnId,
    }),
    workspace: () => plan.workspace,
  });
  return await deliverTelegramFinalOutput({
    applicationSessionId: input.applicationSessionId,
    deliveryIdentity: {
      chatId: plan.target.chatId,
      messageThreadId: plan.target.messageThreadId,
      replyParameters: plan.replyParameters,
    },
    agentSessionId: plan.agentSessionId,
    agentTurnId: input.deliveryTurnId,
    answer,
    replyButtons: replyButtons !== null,
    ...(input.onBrokenSend === "offer" ? { resendOffer: resendOfferDraft(plan) } : {}),
    sendChunk: async (chunk, ordinal, last) => {
      // An authored aside is a second thought, so it arrives after a visible typing pause.
      if (chunk.pacing === "aside") {
        await channel.telegram.startTyping();
        await sleep(asidePauseMilliseconds(chunk.text));
      }
      const post = async (text: string) => {
        const send = async () => await postTelegramPresentationChunk(
          { format: chunk.format, media: chunk.media, ...(chunk.openGroup ? { openGroup: chunk.openGroup } : {}), text },
          channel,
          ordinal === 0 ? replyParameters : undefined,
        );
        return input.onBrokenSend === "repeat" ? await sendWithOneRepeat(plan.agentTurnId, send) : await send();
      };
      return last && replyButtons !== null ? await replyButtons.sendLast(chunk, post) : await post(chunk.text);
    },
  });
}

/**
 * What follows a confirmed delivery: the buttons go live, a scenario records its delivery, the answer
 * enters the group's or the conversation's journal, and replies to it find the conversation.
 */
export async function recordTelegramAnswerDelivered(input: {
  /** The conversation session the journals bind the answer to; null when a resend outlived it. */
  readonly applicationSessionId: string | null;
  readonly plan: TelegramAnswerPlan;
  /** The scenario's receipt: its run completes on a turn's delivery, and only records it on a resend. */
  readonly recordScheduled: (scheduled: ScheduledDeliveryMetadata, firstMessageId: string, deliveredAt: Date) => Promise<void>;
  readonly registerRoutes: (messageIds: readonly string[]) => Promise<void>;
  readonly replyButtons: TurnReplyButtons | null;
  readonly sent: readonly SentTelegramMessage[];
}): Promise<void> {
  const { plan, sent } = input;
  const durableText = stripTelegramAsideDirectives(plan.message);
  await input.replyButtons?.afterDelivery(sent);
  const deliveredAt = new Date();
  if (plan.scheduled) {
    const firstMessage = sent[0];
    if (!firstMessage) {
      throw new Error(
        "AGENT_SCHEDULE_DELIVERY_CONFIRMATION_MISSING: Telegram не подтвердил доставку результата расписания",
      );
    }
    await input.recordScheduled(plan.scheduled, firstMessage.messageId, deliveredAt);
  }
  const { conversationId, forumTopicId, groupId, replyToEntryId } = plan.journal;
  if ((conversationId || groupId) && plan.finishReason === "stop") {
    // The primary delivery receipt is durable before this secondary conversation projection.
    if (groupId) {
      await telegramGroupJournalRepository.recordAgentResponse({
        applicationSessionId: plan.scheduledSession ? null : input.applicationSessionId,
        contentText: durableText,
        deliveredAt,
        groupId,
        messageThreadId: forumTopicId,
        replyToEntryId,
        telegramMessageIds: sent.map((message) => message.messageId),
      });
    } else if (conversationId) {
      await conversationTimelineRepository.recordAgentResponse({
        applicationSessionId: input.applicationSessionId,
        contentText: durableText,
        conversationId,
        deliveredAt,
        messageThreadId: forumTopicId,
        replyToEntryId,
        telegramMessageIds: sent.map((message) => message.messageId),
      });
    }
  }
  if (!plan.scheduledSession) await input.registerRoutes(sent.map((message) => message.messageId));
}

/** A scenario whose answer did not go out ends its run with the delivery's error code. */
async function failScheduledDelivery(plan: TelegramAnswerPlan, scheduled: ScheduledDeliveryMetadata, error: unknown): Promise<void> {
  const errorCode = isAppError(error) ? error.code : "AGENT_TELEGRAM_FINAL_DELIVERY_FAILED";
  console.error(JSON.stringify({
    code: "AGENT_SCHEDULE_FINAL_DELIVERY_FAILED",
    deliveryErrorCode: errorCode,
    ...errorCauseFields(error),
    runId: scheduled.runId,
  }));
  try {
    await agentScheduleDispatchRepository.failRun(plan.applicationSessionId, plan.agentSessionId, errorCode, new Date());
  } catch (persistenceError) {
    // Terminal persistence is secondary: log it without replacing the actionable delivery error.
    console.error(JSON.stringify({
      code: "AGENT_SCHEDULE_FINAL_DELIVERY_FAILURE_PERSISTENCE_FAILED",
      deliveryErrorCode: errorCode,
      errorName: persistenceError instanceof Error ? persistenceError.name : "UnknownError",
      runId: scheduled.runId,
    }));
  }
}

/**
 * The send broke in the network: the answer may or may not have arrived. It is kept with its plan, the
 * chat gets a notice with a button, and the turn goes on as answered; a scenario's run is done.
 */
async function keepBrokenAnswer(plan: TelegramAnswerPlan, offered: TelegramFinalDeliveryOffered): Promise<void> {
  console.error(JSON.stringify({
    agentTurnId: plan.agentTurnId,
    code: "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS",
    ...errorCauseFields(offered.cause),
  }));
  console.info(JSON.stringify({ agentTurnId: plan.agentTurnId, code: "AGENT_ANSWER_RESEND_OFFERED", scheduled: plan.scheduled !== null }));
  if (plan.scheduled) await agentScheduleDispatchRepository.completeOfferedRun(plan.applicationSessionId, plan.agentSessionId, new Date());
}

export type TelegramTurnAnswerOutcome =
  | { readonly status: "delivered"; readonly messages: readonly SentTelegramMessage[] }
  | { readonly status: "offered" };

/** The live turn's final answer: sent under the turn's own key, its receipts recorded. */
export async function deliverTelegramTurnAnswer(input: {
  readonly channel: TelegramEventContext;
  /** People outside the family read this chat (`isOpenGroupChat`). */
  readonly openGroup: boolean;
  readonly plan: TelegramAnswerPlan;
  readonly registerRoutes: (messageIds: readonly string[]) => Promise<void>;
  readonly replyButtons: TurnReplyButtons | null;
}): Promise<TelegramTurnAnswerOutcome> {
  const { plan } = input;
  let sent: SentTelegramMessage[];
  try {
    sent = await sendTelegramAnswer({
      applicationSessionId: plan.applicationSessionId,
      channel: input.channel,
      deliveryTurnId: plan.agentTurnId,
      onBrokenSend: input.openGroup ? "repeat" : "offer",
      plan,
      replyButtons: input.replyButtons,
    });
  } catch (error) {
    if (error instanceof TelegramFinalDeliveryOffered) {
      await keepBrokenAnswer(plan, error);
      return { status: "offered" };
    }
    if (plan.scheduled) await failScheduledDelivery(plan, plan.scheduled, error);
    throw error;
  }
  await recordTelegramAnswerDelivered({
    applicationSessionId: plan.applicationSessionId,
    plan,
    recordScheduled: async (scheduled, firstMessageId, deliveredAt) => {
      await agentScheduleDispatchRepository.completeDeliveredRun({
        applicationSessionId: plan.applicationSessionId,
        content: stripTelegramAsideDirectives(plan.message),
        deliveredAt,
        agentSessionId: plan.agentSessionId,
        familyId: scheduled.familyId,
        groupId: scheduled.groupId,
        messageThreadId: scheduled.messageThreadId,
        ownerUserId: scheduled.ownerUserId,
        runId: scheduled.runId,
        scheduledFor: new Date(scheduled.scheduledFor),
        scope: scheduled.scope,
        telegramChatId: scheduled.telegramChatId,
        telegramMessageId: firstMessageId,
        title: scheduled.title,
      });
    },
    registerRoutes: input.registerRoutes,
    replyButtons: input.replyButtons,
    sent,
  });
  return { messages: sent, status: "delivered" };
}
