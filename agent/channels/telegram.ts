/**
 * Osinara's Telegram channel on the runtime: the application's hooks and turn-event handlers.
 *
 * Exports:
 * - `telegramTurnEvents`: what happens on each event of a Telegram turn.
 * - `telegramChannelHooks`: application authorization of messages and buttons.
 * - `createTelegramIngress`: the durable webhook ingress over the runtime's dispatch.
 *
 * Constructs:
 * - Verified webhook transport with durable PostgreSQL ingress.
 * - Application-owned family/group authorization in `onMessage`.
 * - Durable identity-bound HITL callbacks and replies.
 * - Validated attachment persistence with model-safe workspace references.
 * - Completed ordinary/Rich Message or silent reaction delivery without speculative chat drafts.
 * - Interim progress notices delivered at most once per assistant step of an interactive turn.
 * - Scheduled final delivery bound to its owner-approved Telegram chat and forum topic.
 * - An open group never hears of the bot's own failure: neither a notice nor a resend button.
 * - Verified group replies anchored to the triggering member message, unless the model marked the
 *   answer as a standalone message or names another message of the chat to answer (#652).
 * - Successfully delivered final group output persisted as one logical timeline entry.
 * - A wake-up turn runs as an ordinary turn of its conversation without progress notices or
 *   reactions, closes its schedule run on completion, and spends no conversation turn budget.
 */
import type { TelegramTurnEvents } from "../runtime/telegram/channel-types.js";
import type { TelegramChannelHooks } from "../runtime/telegram/telegram-dispatch.js";
import { createTelegramDurableIngress, type DurableIngressDependencies } from "../lib/telegram-durable-ingress.js";
import { handleTelegramMessage } from "../lib/telegram-on-message.js";
import { telegramOutputWithoutMemoryDirective } from "../lib/telegram-progress.js";
import { logTelegramSilentTurn } from "../lib/telegram-silent-turn.js";
import { deliverTelegramProgressNotice } from "../lib/telegram-progress-notice.js";
import { recordMemoryUsageDeclaration } from "../lib/memory-usage-report.js";
import { deliverTelegramTurnAnswer, telegramAnswerPlan } from "../lib/telegram-answer-delivery.js";
import { prepareTelegramTurn } from "../lib/telegram-turn-preparation.js";
import { answerDrafts, startAnswerDraft } from "../lib/telegram-answer-draft/answer-draft-turns.js";
import { reportUndeliveredReplyButtons, turnReplyButtons } from "../lib/reply-buttons/reply-button-delivery.js";
import { dismissReplyButtonsOnMessage } from "../lib/reply-buttons/reply-button-dismissal.js";
import { handleReplyButtonPress } from "../lib/reply-buttons/reply-button-press.js";
import { replyButtonsOnArrival } from "../lib/reply-buttons/reply-button-arrival.js";
import {
  applicationSessionId,
  registerTelegramDeliveredMessageRoutes,
} from "../lib/sessions/session-context.js";
import { failureEndsConversation } from "../lib/sessions/session-policy.js";
import { sessionRepository } from "../lib/sessions/session-repository.js";
import { authorizeTelegramHitlCallback } from "../lib/telegram-hitl/callback-authorization.js";
import { handleTelegramInputRequested } from "../lib/telegram-hitl/input-request.js";
import { telegramHitlApprovalRepository } from "../lib/telegram-hitl/approval-repository.js";
import { answerReplyTarget } from "../lib/message-links/answer-messages.js";
import { telegramTurnReplyParameters } from "../lib/telegram-reply.js";
import { agentScheduleDispatchRepository } from "../lib/agent-schedules/agent-schedule-dispatch-repository.js";
import {
  isScheduledSession,
  scheduledDeliveryMetadata,
} from "../lib/agent-schedules/scheduled-session.js";
import {
  requireScheduledTelegramTarget,
  SCHEDULED_TELEGRAM_TARGET_MISMATCH_CODE,
  scheduledTelegramTargetMatches,
} from "../lib/agent-schedules/scheduled-telegram-target.js";
import { recordTelegramFailure } from "../lib/operational-incidents/telegram-failure.js";
import { isOpenGroupChat } from "../lib/open-group.js";
import { setTelegramTurnReaction } from "../lib/telegram-turn-reaction.js";
import {
  releaseMemoryTurnSources,
  releaseResumedMemoryTurnSources,
} from "../lib/memory-turn-source.js";
import { accountlessActorApprovalError } from "../lib/telegram-session-actor.js";
import {
  finishConversationWakeupTurn,
  isConversationWakeupTurn,
} from "../lib/conversation-wakeups/conversation-wakeup-events.js";
import { transcribeTelegramVoice } from "../lib/groq-voice-transcription.js";
import { telegramIngressRepository } from "../lib/telegram-ingress-repository.js";
import { captureApiKeyMessage } from "../lib/api-keys/api-key-intake.js";
import { captureConnectorSecret } from "../lib/connector-secret-capture.js";
import { captureInOrder } from "../lib/message-capture.js";
import { answerCallbackQuietly } from "../lib/telegram-quiet-callback-answer.js";
import {
  disconnectedGroupApprovalRefusal,
  isDisconnectedGroupTurn,
  logDisconnectedGroupTurnSilenced,
} from "../lib/group-connection/group-connection-turn.js";
import { createTelegramVoiceAuthorizer } from "../lib/telegram-voice-authorization.js";
import { telegramRepository } from "../lib/telegram-repository.js";
import { handleSoftwareUpdateCallback } from "../lib/software-updates/callback.js";
import { answerResendOnArrival, handleAnswerResendCallback } from "../lib/answer-resend/answer-resend-callback.js";
import { recordOperationalIncident } from "../lib/operational-incidents/owner-alerts.js";
import { TELEGRAM_INGRESS_LEASE_MS } from "../config.js";
import { noticeFailedTurn } from "../lib/telegram-turn-failure-notice.js";

/** A finished turn releases its sources, and a continuation those of the turns it resumes. */
async function releaseTurnSources(ctx: Parameters<TelegramTurnEvents["turn.completed"]>[2]): Promise<void> {
  await releaseMemoryTurnSources(ctx);
  await releaseResumedMemoryTurnSources(ctx);
}

/**
 * The end of a turn whose person or chat has no access any more, by the owner's own decision (#642): what it was running
 * for stops with it, and nobody is told of a failure. A person's private session is closed by then already.
 */
async function closeWithdrawnTurn(ctx: Parameters<TelegramTurnEvents["turn.completed"]>[2]): Promise<void> {
  await answerDrafts.close(ctx.session.turn.id);
  await releaseTurnSources(ctx);
  const sessionId = applicationSessionId(ctx);
  await finishConversationWakeupTurn(ctx, { kind: "withdrawn" });
  if (isScheduledSession(ctx)) await agentScheduleDispatchRepository.withdrawRun(sessionId, ctx.session.id, new Date());
  await sessionRepository.retireCancelledSession(sessionId);
  await telegramHitlApprovalRepository.clearForAgentSession(sessionId, ctx.session.id);
}

export const telegramTurnEvents: TelegramTurnEvents = {
  async "input.requested"(data, channel, ctx) {
    answerDrafts.pause(ctx.session.turn.id);
    const refusal = accountlessActorApprovalError(ctx.session.auth);
    if (refusal) throw refusal;
    if (await isDisconnectedGroupTurn(ctx.session.auth)) throw disconnectedGroupApprovalRefusal();
    return await handleTelegramInputRequested(data, channel, ctx);
  },
  "message.progress"(data, turn) {
    answerDrafts.text(turn.id, data.textSoFar);
  },
  async "actions.requested"(_data, channel, ctx) {
    if (await isDisconnectedGroupTurn(ctx.session.auth)) return;
    // A private chat's presenter shows "typing" itself; a group, a scheduled run and a wake-up as before.
    if (!answerDrafts.toolsStarted(ctx.session.turn.id) && !startAnswerDraft(channel, ctx)) await channel.telegram.startTyping();
  },
  async "message.completed"(data, channel, ctx) {
    // The draft stops before any message goes: one landing after it would show again.
    await answerDrafts.beforeMessage(ctx.session.turn.id);
    // Model-authored pre-tool text is a user-visible progress update, not technical tool noise.
    // A background run — scheduled or a wake-up — reports only its result, or stays silent.
    if ((isScheduledSession(ctx) || isConversationWakeupTurn(ctx)) && data.finishReason !== "stop") return;
    const { declaration, output } = telegramOutputWithoutMemoryDirective(data);
    if (!output) return;
    const sessionId = applicationSessionId(ctx);
    if (!await sessionRepository.isCurrentAgentSession(sessionId, ctx.session.id)) return;
    // The owner disconnected the group while this turn ran: it says nothing more there (#465).
    if (await isDisconnectedGroupTurn(ctx.session.auth)) {
      logDisconnectedGroupTurnSilenced({
        agentSessionId: ctx.session.id, agentTurnId: ctx.session.turn.id, auth: ctx.session.auth, what: output.kind,
      });
      if (isScheduledSession(ctx)) await agentScheduleDispatchRepository.completeSilentRun(sessionId, ctx.session.id, new Date());
      return;
    }
    // Behind the barrier: a superseded session must not move counters either.
    await recordMemoryUsageDeclaration({
      auth: ctx.session.auth,
      declaration,
      agentSessionId: ctx.session.id,
      finishReason: data.finishReason,
      turnId: ctx.session.turn.id,
    });
    if (output.kind === "silence") {
      // The model chose to deliver nothing; the trigger it stayed quiet on is the useful signal.
      logTelegramSilentTurn({
        auth: ctx.session.auth.current,
        agentSessionId: ctx.session.id,
        agentTurnId: ctx.session.turn.id,
      });
      // A scenario may skip an empty report: the run is done, so turn completion finds nothing to fail.
      if (isScheduledSession(ctx)) {
        await agentScheduleDispatchRepository.completeSilentRun(sessionId, ctx.session.id, new Date());
      }
      return;
    }
    if (output.kind === "progress") {
      reportUndeliveredReplyButtons(output.replyButtons, { agentTurnId: ctx.session.turn.id });
      await deliverTelegramProgressNotice({
        applicationSessionId: sessionId,
        channel,
        agentSessionId: ctx.session.id,
        agentTurnId: ctx.session.turn.id,
        message: output.message,
        session: ctx.session,
        stepIndex: data.stepIndex,
      });
      return;
    }
    const currentAttributes = ctx.session.auth.current?.attributes;
    const scheduledDelivery = scheduledDeliveryMetadata(ctx);
    if (output.kind === "reaction") {
      await setTelegramTurnReaction({ besideText: false, channel, ctx, emoji: output.emoji });
      return;
    }
    const message = output.message;
    if (scheduledDelivery) {
      // Database authorization is meaningful only when it protects the exact active side-effect target.
      requireScheduledTelegramTarget(channel.telegram, scheduledDelivery);
      await agentScheduleDispatchRepository.authorizeDelivery({
        applicationSessionId: sessionId,
        agentSessionId: ctx.session.id,
        familyId: scheduledDelivery.familyId,
        groupId: scheduledDelivery.groupId,
        messageThreadId: scheduledDelivery.messageThreadId,
        ownerUserId: scheduledDelivery.ownerUserId,
        runId: scheduledDelivery.runId,
        scope: scheduledDelivery.scope,
        telegramChatId: scheduledDelivery.telegramChatId,
      });
    }
    // The reply context is verified even when unused: a standalone answer is the model's choice
    // and must not switch off the integrity check. The chat and topic stay bound to the turn.
    const turnReplyParameters = isScheduledSession(ctx)
      ? undefined
      : telegramTurnReplyParameters(channel.state, ctx);
    // A message the model chose to answer (#652) is looked up in this very group and topic.
    const replyTarget = output.replyTo === undefined || isScheduledSession(ctx)
      ? null
      : await answerReplyTarget({ attributes: currentAttributes, number: output.replyTo, turnId: ctx.session.turn.id });
    const replyParameters = replyTarget !== null
      ? { allow_sending_without_reply: true as const, message_id: Number(replyTarget.telegramMessageId) }
      : output.standalone ? undefined : turnReplyParameters;
    const plan = telegramAnswerPlan({
      applicationSessionId: sessionId,
      channel,
      ctx,
      finishReason: data.finishReason,
      message,
      replyButtonRows: output.replyButtons?.rows ?? null,
      replyParameters,
      ...(replyTarget === null ? {} : { replyToEntryId: replyTarget.entryId }),
      scheduled: scheduledDelivery,
    });
    // Buttons the model wrote go out inside the last message of its final answer.
    const replyButtons = turnReplyButtons({
      agentSessionId: ctx.session.id,
      agentTurnId: ctx.session.turn.id,
      attributes: currentAttributes,
      found: output.replyButtons,
      telegramChatId: channel.telegram.chatId,
    });
    const outcome = await deliverTelegramTurnAnswer({
      channel,
      openGroup: isOpenGroupChat(ctx.session.auth, channel.telegram.chatId),
      plan,
      registerRoutes: async (messageIds) => await registerTelegramDeliveredMessageRoutes(channel, ctx, messageIds),
      replyButtons,
    });
    // The text matters more, so it goes first; the reaction can no longer fail the turn.
    if (output.reaction !== undefined && outcome.status === "delivered") {
      await setTelegramTurnReaction({ besideText: true, channel, ctx, emoji: output.reaction });
    }
  },
  async "turn.failed"(data, channel, ctx) {
    // Recovery closes with this code a turn whose person or chat lost access while the process was down (#542).
    if (data.code === "AGENT_TURN_ACCESS_REVOKED") {
      await closeWithdrawnTurn(ctx);
      return;
    }
    // Before the failure notice, so no draft lands after it.
    await answerDrafts.close(ctx.session.turn.id);
    // Terminal failure releases the temporary timeline retention after all tool writes have stopped.
    await releaseTurnSources(ctx);
    // First, so a failing failure notice below cannot leave the wake-up's schedule leased for good.
    await finishConversationWakeupTurn(ctx, { code: data.code, kind: "failed" });
    const sessionId = applicationSessionId(ctx);
    const scheduledDelivery = scheduledDeliveryMetadata(ctx);
    let notifyFailure = true;
    if (scheduledDelivery) {
      const failedAt = new Date();
      if (!scheduledTelegramTargetMatches(channel.telegram, scheduledDelivery)) {
        // Never notify a target that was not approved for this run; close it without Telegram I/O.
        console.error(JSON.stringify({
          activeTelegramChatId: channel.telegram.chatId,
          activeTelegramMessageThreadId: channel.telegram.messageThreadId ?? null,
          code: SCHEDULED_TELEGRAM_TARGET_MISMATCH_CODE,
          expectedTelegramChatId: scheduledDelivery.telegramChatId,
          expectedTelegramMessageThreadId: scheduledDelivery.messageThreadId,
          runId: scheduledDelivery.runId,
          turnErrorCode: data.code,
        }));
        await agentScheduleDispatchRepository.failRun(
          sessionId,
          ctx.session.id,
          SCHEDULED_TELEGRAM_TARGET_MISMATCH_CODE,
          failedAt,
        );
        notifyFailure = false;
      } else {
        notifyFailure = await agentScheduleDispatchRepository.failRunForNotification(
          {
            applicationSessionId: sessionId,
            agentSessionId: ctx.session.id,
            familyId: scheduledDelivery.familyId,
            groupId: scheduledDelivery.groupId,
            messageThreadId: scheduledDelivery.messageThreadId,
            ownerUserId: scheduledDelivery.ownerUserId,
            runId: scheduledDelivery.runId,
            scope: scheduledDelivery.scope,
            telegramChatId: scheduledDelivery.telegramChatId,
          },
          data.code,
          failedAt,
        );
      }
    }
    if (notifyFailure) {
      const updateId = ctx.session.auth.current?.attributes.osinaraTelegramUpdateId;
      await recordTelegramFailure({ sessionId: ctx.session.id, turnId: ctx.session.turn.id,
        ...(typeof updateId === "string" ? { updateId } : {}), code: data.code, message: data.message, chatId: channel.telegram.chatId });
    }
    await sessionRepository.recordTurnFailed(sessionId, ctx.session.id, failureEndsConversation(data.code));
    await telegramHitlApprovalRepository.clearForAgentSession(sessionId, ctx.session.id);
    // The person whose message got no answer hears it in the chat (#561); a replay sends nothing again.
    if (!scheduledDelivery) {
      await noticeFailedTurn({ applicationSessionId: sessionId, channel, code: data.code, ctx });
    }
  },
  async "turn.cancelled"(_data, _channel, ctx) {
    await closeWithdrawnTurn(ctx);
  },
  async "turn.started"(data, channel, ctx) {
    // "Typing" shows at once: preparing the turn reads memory and may take seconds.
    startAnswerDraft(channel, ctx);
    await prepareTelegramTurn(data, channel, ctx);
  },
  async "turn.completed"(_data, channel, ctx) {
    // Answered or parked for a person: either way nothing more shows for this turn.
    await answerDrafts.close(ctx.session.turn.id);
    const sessionId = applicationSessionId(ctx);
    const awaitingApproval = await sessionRepository.hasPendingOperation(sessionId, ctx.session.id);
    // A parked HITL turn retains its source set until the turn finishes.
    if (!awaitingApproval) await releaseTurnSources(ctx);
    if (isScheduledSession(ctx) && !awaitingApproval) {
      // Successful scheduled runs are completed atomically with Telegram delivery above.
      await agentScheduleDispatchRepository.failRun(
        sessionId,
        ctx.session.id,
        "AGENT_SCHEDULE_DELIVERY_CONFIRMATION_MISSING",
        new Date(),
      );
    }
    // A parked wake-up has already asked its question; the run is done either way.
    await finishConversationWakeupTurn(ctx, { askedPerson: awaitingApproval, kind: "ended" });
    await sessionRepository.recordTurnCompleted(sessionId, ctx.session.id, awaitingApproval, !isConversationWakeupTurn(ctx));
    if (!awaitingApproval) {
      await telegramHitlApprovalRepository.clearForAgentSession(sessionId, ctx.session.id);
    }
  },
};

export const telegramChannelHooks: Pick<TelegramChannelHooks, "onHitlCallbackQuery" | "onMessage"> = {
  onHitlCallbackQuery: authorizeTelegramHitlCallback,
  onMessage: handleTelegramMessage,
};

const authorizeTelegramVoice = createTelegramVoiceAuthorizer(telegramRepository);

/** The production ingress over the runtime's dispatch and turn runner. */
export function createTelegramIngress(runtime: Pick<DurableIngressDependencies, "dispatch" | "privateQuestions" | "processConversationWakeup" | "runTurn">) {
  return createTelegramDurableIngress({
    ...runtime,
    acceptChatUpdate(message, incomingUpdateId) {
      return telegramIngressRepository.acceptChatUpdate({
        chatId: message.chat.id,
        chatType: message.chat.type,
        updateId: incomingUpdateId,
      });
    },
    answerCallbackQuietly,
    authorizeVoice: authorizeTelegramVoice,
    botUsername: requiredBotUsername(),
    captureMessage: captureInOrder([captureApiKeyMessage, captureConnectorSecret]),
    dismissReplyButtons: dismissReplyButtonsOnMessage,
    handleReplyButtonPress,
    replyButtonsOnArrival,
    handleSoftwareUpdateCallback,
    handleAnswerResendCallback,
    answerResendOnArrival,
    leaseMilliseconds: TELEGRAM_INGRESS_LEASE_MS,
    reportFailure: recordOperationalIncident,
    repository: telegramIngressRepository,
    transcribeVoice: transcribeTelegramVoice,
  });
}

function requiredBotUsername(): string {
  const username = process.env.TELEGRAM_BOT_USERNAME;
  if (!username) throw new Error("AGENT_TELEGRAM_CONFIG_MISSING: Не задано имя Telegram-бота");
  return username;
}
