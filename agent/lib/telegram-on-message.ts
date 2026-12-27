/**
 * Telegram inbound authorization boundary.
 *
 * Exports:
 * - `createTelegramMessageHandler`: builds an independently testable authorization handler.
 * - `handleTelegramMessage`: production handler using PostgreSQL repositories.
 *
 * Key constructs:
 * - Group reply routing accepts bot or sender-less references only for exact known routes.
 * - Timeline-proven agent replies can start a fresh message turn after application session rotation.
 * - One server-clock snapshot anchors all time-sensitive work and model context in an accepted turn.
 * - Registered groups project the verified dynamic skill policy into turn auth.
 * - A message a running turn already saw with a tool result carries a trusted notice, so its own
 *   turn does not repeat the work.
 * - Production side-effect adapters are assembled in `telegram-on-message-repositories.ts`.
 */
import type { TelegramInboundResult } from "../runtime/telegram/channel-types.js";
import type { TelegramMessage } from "../runtime/telegram/inbound.js";

import type { TelegramAttachmentImport } from "./attachments/telegram-workspace-attachments.js";
import { AppError } from "./app-error.js";
import { bindTelegramConversationTimeline } from "./telegram-conversation-timeline.js";
import { evaluateConversationAccess } from "./family-access.js";
import { parseInvitationStartCommand } from "./invitation-code.js";
import { CONVERSATION_TIMELINE_SELECTION_MAX_ENTRIES } from "./memory-config.js";
import { handleTelegramEnrollmentBoundary } from "./telegram-enrollment-boundary.js";
import { groupCanonicalContinuationToken } from "./sessions/group-canonical-token.js";
import {
  isSpokenTelegramMessage,
  isTelegramSlashCommand,
  replyToAgentTrigger,
  type TelegramGroupTurnTrigger,
  telegramGroupTurnTrigger,
} from "./telegram-message-policy.js";
import { telegramDisplayText, telegramForumTopicId, telegramInboundText } from "./telegram-group-message-storage.js";
import { deliverPendingMemoryThreadNotice } from "./telegram-memory-thread-notice.js";
import { verifiedTelegramProfileSignals } from "./telegram-profile-subjects.js";
import { sameTelegramGroupPolicy } from "./telegram-group-policy-snapshot.js";
import {
  telegramAttachmentScope,
  telegramProactiveDeliveryAuthorization,
  telegramProfileName,
  telegramSessionScope,
  telegramWorkspaceAuthorization,
} from "./telegram-on-message-context.js";
import { buildTelegramTurnResult } from "./telegram-turn-result.js";
import { privatePlaceOf } from "./private-topics/private-topic-place.js";
import { telegramBaseContinuationToken, telegramReplyContinuationTokens } from "./telegram-reply-routing.js";
import { authorizeTelegramReply } from "./telegram-reply-authorization.js";
import { telegramReplyAttachmentTarget } from "./telegram-reply-attachment.js";
import { replyTargetForTurn } from "./telegram-reply-target.js";
import {
  productionTelegramMessageRepositories,
  type TelegramMessageRepositories,
} from "./telegram-on-message-repositories.js";
import { telegramInboundActor } from "./telegram-inbound-actor.js";
import type { TelegramPreparationContext } from "./telegram-ingress-preparation.js";
import type { PreparedSession } from "./sessions/session-repository.js";
import { createTurnInterjectionMarker } from "./turn-interjection/turn-interjection-block.js";

// Every accepted group turn owes the model its trigger; reaching dispatch without one is a bug.
function requireGroupTurnTrigger(
  trigger: TelegramGroupTurnTrigger | null,
): TelegramGroupTurnTrigger {
  if (trigger === null) {
    throw new Error(
      "AGENT_TELEGRAM_TURN_TRIGGER_MISSING: Для группового хода не определён сигнал обращения",
    );
  }
  return trigger;
}

export function createTelegramMessageHandler(repositories: TelegramMessageRepositories) {
  return async function handleMessage(
    ctx: TelegramPreparationContext,
    message: TelegramMessage,
  ): Promise<TelegramInboundResult> {
    const actor = telegramInboundActor(message);
    if (!actor || message.chat.type === "channel") return null;

    // Resolve invocation from verified channel data before any identity or model work.
    const botUsername = ctx.telegram.botUsername;
    if (!botUsername) {
      throw new Error("AGENT_TELEGRAM_CONFIG_MISSING: Не задано имя Telegram-бота");
    }
    // The model reads the description of non-text content and a forward note; routing reads only
    // what the person wrote, so neither a forwarded command nor a description addresses the bot.
    const dispatchText = telegramDisplayText(message);
    const routingText = isSpokenTelegramMessage(message) ? message.caption : telegramInboundText(message);
    let groupTurnTrigger = telegramGroupTurnTrigger({ ...message, text: routingText }, botUsername);
    let addressed = message.chat.type === "private" || groupTurnTrigger !== null;
    const unsupportedGroupSlashCommand = message.chat.type !== "private" &&
      isTelegramSlashCommand(routingText);
    let verifiedReplyRoute: string | undefined;
    let exactReplyRoute: string | undefined;
    let hasResumableReplyRoute = false;

    const invitationCode = isSpokenTelegramMessage(message)
      ? null
      : parseInvitationStartCommand(message.text, botUsername);
    if (invitationCode && message.chat.type !== "private") {
      // Leaked deep links in any group are dropped silently before identity or session work.
      return null;
    }

    // Registered group policy is required before passive messages may be persisted.
    const groupChatType = message.chat.type === "group" || message.chat.type === "supergroup"
      ? message.chat.type
      : null;
    const group = groupChatType === null
      ? null
      : await repositories.telegram.findGroup(message.chat.id, groupChatType);
    // Neither a channel nor another bot owns an application account. Both participate only in the
    // untrusted external zone, and never in the mode reserved for the verified human owner.
    if (actor.kind !== "telegram_user" &&
      (group?.type !== "external" || group.messageMode === "owner_only")) return null;
    const groupTopicId = group ? telegramForumTopicId(message) : null;
    let journalDuplicate = false;
    let inboundTimeline: Awaited<
      ReturnType<TelegramMessageRepositories["journal"]["record"]>
    > | null = null;
    // Whatever participants send in a registered group stays remote until a tool consumes this
    // safe opaque reference; every group sees it, no grant decides.
    const hasLazyGroupAttachment = group !== null && message.attachments.length > 0;
    if (message.chat.type !== "private") {
      if (!group) return null;
      // A person the owner removed may still sit in the family's group: nothing they write joins its history (#642).
      if (group.type === "family_private" && actor.kind === "telegram_user" &&
        await repositories.formerPeople.isFormerMember(actor.id, group.familyId)) return null;
      // Every registered group shares one timeline independently of whether this message starts a turn.
      inboundTimeline = await repositories.journal.record(group.groupId, message, actor);
      if (inboundTimeline.status === "duplicate") {
        journalDuplicate = true;
        if (!hasLazyGroupAttachment && !ctx.ingressRecovery) return null;
      }
      if (unsupportedGroupSlashCommand) {
        if (inboundTimeline.status === "inserted" && actor.kind !== "telegram_channel") {
          await repositories.memoryReview.observeGroupMessage({
            groupId: group.groupId,
            timelineEntryId: inboundTimeline.entryId,
          });
        }
        return null;
      }
      if (inboundTimeline.replyToAgent) {
        addressed = true;
        groupTurnTrigger = replyToAgentTrigger(groupTurnTrigger);
      }
      const routeEligibleReply = message.replyToMessage &&
        (inboundTimeline.replyToAgent || message.replyToMessage.from?.isBot !== false);
      if (routeEligibleReply) {
        // Telegram may omit the sender entirely from a compact Rich Message reply reference.
        // A route proves a bot/sender-less anchor, but never overrides an explicit user sender.
        const candidateRoutes = telegramReplyContinuationTokens(message);
        exactReplyRoute = candidateRoutes[0];
        for (const candidateRoute of candidateRoutes) {
          if (await repositories.session.hasRoute(candidateRoute)) {
            addressed = true;
            groupTurnTrigger = replyToAgentTrigger(groupTurnTrigger);
            verifiedReplyRoute = candidateRoute;
            hasResumableReplyRoute = true;
            break;
          }
        }
      }
      if (inboundTimeline.replyToAgent && exactReplyRoute === undefined) {
        throw new Error(
          "AGENT_TELEGRAM_TIMELINE_REPLY_ROUTE_MISSING: Для подтверждённого ответа в истории отсутствует Telegram-маршрут",
        );
      }
      // Authorized family attachment references are retained without waking the model.
      if (!addressed && !hasLazyGroupAttachment) {
        if (inboundTimeline.status === "inserted") {
          if (actor.kind !== "telegram_channel") await repositories.memoryReview.observeGroupMessage({
            groupId: group.groupId,
            timelineEntryId: inboundTimeline.entryId,
          });
        }
        return null;
      }
      // An addressed message joins the review queue like any other (#569): the background review is
      // the only reader of group memory, and a topic where people only address the agent needs a queue.
      if (addressed && inboundTimeline.status === "inserted" && actor.kind !== "telegram_channel") {
        await repositories.memoryReview.observeGroupMessage({
          groupId: group.groupId,
          timelineEntryId: inboundTimeline.entryId,
        });
      }
    } else if (!addressed) {
      return null;
    }

    const identity = actor.kind === "telegram_user"
      ? await repositories.telegram.findIdentity(actor.id)
      : null;

    // Group policy and identity are separate DB records. Re-reading the group establishes a
    // fail-closed authorization boundary if owner-only mode, type, or capabilities changed while
    // the incoming message was journaled and participant identity was resolved.
    if (group && groupChatType !== null && !sameTelegramGroupPolicy(
      group,
      await repositories.telegram.findGroup(message.chat.id, groupChatType),
    )) {
      return null;
    }

    // Owner-only external groups retain everyone's timeline but dispatch solely for the current
    // persisted Osinara owner; Telegram administrator status never grants application authority.
    // A passive message never dispatches, so its media goes on to be kept like anyone's.
    if (
      addressed &&
      group?.messageMode === "owner_only" &&
      (
        identity?.familyId !== group.familyId ||
        identity.role !== "owner"
      )
    ) return null;

    if (actor.kind === "telegram_user" && await handleTelegramEnrollmentBoundary({
      ctx,
      identity,
      invitationCode,
      message,
      repositories,
    })) return null;

    // Auth attributes carry only values derived from the verified webhook and persisted policy.
    const decision = evaluateConversationAccess({
      actorKind: actor.kind,
      chat: { id: message.chat.id, type: message.chat.type },
      identity,
      registeredGroup: group,
    });
    if (!decision.allowed) {
      // Group denials remain silent; private users receive a safe enrollment hint.
      if (message.chat.type === "private") await ctx.telegram.sendMessage(decision.error.message);
      return null;
    }

    const access = decision.access;
    const turnStartedAt = new Date();

    // Authorization precedes private persistence. Group persistence already occurred before trigger
    // evaluation so passive registered-group messages remain complete.
    const timelineBinding = await bindTelegramConversationTimeline({
      conversations: repositories.conversations,
      existingGroupTimeline: inboundTimeline,
      familyId: access.familyId,
      groupId: group?.groupId ?? null,
      message,
      timeline: repositories.timeline,
    });
    const conversation = timelineBinding.conversation;
    inboundTimeline = timelineBinding.inboundTimeline;
    if (message.chat.type === "private" && inboundTimeline.status === "duplicate" && !ctx.ingressRecovery) return null;
    // Group media stays remote until a mode-authorized tool consumes this safe opaque reference.
    const currentAttachment = hasLazyGroupAttachment && group
      ? await repositories.attachmentReferences.record(group.groupId, message)
      : null;
    const replyAttachmentTarget = group && inboundTimeline
      ? telegramReplyAttachmentTarget(message, group)
      : null;
    const replyAttachment = replyAttachmentTarget && group && inboundTimeline
      ? await repositories.attachmentReferences.captureReplyTarget(
        group.groupId,
        inboundTimeline.entryId,
        replyAttachmentTarget,
      )
      : null;
    const lazyAttachment = currentAttachment ?? replyAttachment;
    if (!addressed || (journalDuplicate && !ctx.ingressRecovery)) {
      if (!addressed && !journalDuplicate && group && inboundTimeline &&
        actor.kind !== "telegram_channel") {
        await repositories.memoryReview.observeGroupMessage({
          groupId: group.groupId,
          timelineEntryId: inboundTimeline.entryId,
        });
      }
      return null;
    }

    // The accepted verified message reactivates exactly its participant identity before profile
    // selection. This does not enumerate or inject every participant in the conversation.
    await repositories.conversations.syncTimelineParticipants(conversation.id, [inboundTimeline.entryId]);
    // A persisted agent timeline anchor is trusted even when Telegram omits compact sender metadata.
    const replyAuthorization = await authorizeTelegramReply({
      actor,
      botUsername,
      exactReplyRoute,
      hasResumableReplyRoute,
      hitl: repositories.hitl,
      message,
      replyToAgent: inboundTimeline?.replyToAgent === true,
      sendMessage: (text) => ctx.telegram.sendMessage(text),
      verifiedReplyRoute,
    });
    if (!replyAuthorization.accepted) return null;
    verifiedReplyRoute = replyAuthorization.verifiedReplyRoute;

    // Context snapshots and one-time notices are consumed only after reply authorization has
    // proved that this accepted message will continue into an agent turn.
    const profileSignals = actor.kind !== "telegram_channel"
      ? verifiedTelegramProfileSignals(message)
      : { explicitMentionTelegramUserIds: [], replyTelegramUserId: null };
    // Thread lifecycle is silent in shared chats; only a verified private turn may consume notices.
    if (message.chat.type === "private") {
      if (actor.kind !== "telegram_user") {
        throw new Error("AGENT_TELEGRAM_ACTOR_INVALID: Личный чат требует Telegram user identity");
      }
      await deliverPendingMemoryThreadNotice({
        familyId: access.familyId,
        groupId: access.groupId,
        role: access.role,
        scopes: access.memoryScopes,
        telegramActorId: actor.id,
        telegramActorKind: actor.kind,
        telegramUserId: actor.id,
        userId: access.userId,
      }, conversation.id,
        repositories.threadNotices, (text) => ctx.telegram.sendMessage(text));
    }
    if (group) {
      const policyNotice = await repositories.profilePolicies.claimPendingGroupNotice(group.groupId);
      if (policyNotice) {
        await ctx.telegram.sendMessage(policyNotice.text);
        await repositories.profilePolicies.markGroupNoticePresented({
          deliveryToken: policyNotice.deliveryToken,
          noticeRef: policyNotice.noticeRef,
        });
      }
    }

    let storedAttachments: TelegramAttachmentImport[] = [];
    if (
      message.attachments.length > 0 &&
      message.chat.type === "private"
    ) {
      storedAttachments = await repositories.attachments.persist({
        attachments: message.attachments,
        auth: telegramWorkspaceAuthorization(decision, group, message),
        chatId: message.chat.id,
        messageId: message.messageId,
        scope: telegramAttachmentScope(decision),
      });
    }
    // One instant anchors session rotation, pending-delivery visibility, and model-visible time.
    const resolvedSessionScope = telegramSessionScope(decision);
    const privatePlace = message.chat.type === "private"
      ? await privatePlaceOf({
        conversationId: conversation.id, message, replyToSequenceId: inboundTimeline.replyToSequenceId,
        ...(verifiedReplyRoute === undefined ? {} : { verifiedReplyRoute }),
      }, { timeline: repositories.timeline, topics: repositories.privateTopics })
      : null;
    const forumTopicId = privatePlace === null ? groupTopicId : privatePlace.forumTopicId;
    const verifiedForumTopicId = forumTopicId === null ? null : Number(forumTopicId);
    const baseContinuationToken = group
      ? groupCanonicalContinuationToken(group.groupId, verifiedForumTopicId)
      : privatePlace?.continuationToken ?? telegramBaseContinuationToken(message, verifiedReplyRoute);
    const appSession: PreparedSession = await repositories.session.prepareTurn({
      baseContinuationToken,
      familyId: access.familyId,
      kind: "canonical",
      now: turnStartedAt,
      telegramForumTopicId: verifiedForumTopicId,
      ...resolvedSessionScope,
    });
    // A running turn of this same conversation may already have seen this message with a tool result.
    const shownDuringTurn = ctx.ingressRecovery
      ? await repositories.turnInterjections.findDeliveredContentKind(ctx.ingressRecovery.updateId, appSession.id)
      : null;
    // Messages its author sends while this turn works can reach it only in the trusted zones.
    const turnInterjectionMarker = ctx.ingressRecovery &&
      actor.kind === "telegram_user" && (group === null || group.type === "family_private")
      ? createTurnInterjectionMarker()
      : null;
    // The same trusted turns learn which of the author's wake-ups wait in this chat, to relate the
    // message to them; a person without an account has none.
    const plannedWakeups = ctx.ingressRecovery && turnInterjectionMarker !== null && access.userId !== null
      ? await repositories.conversationWakeups.listPlanned(ctx.ingressRecovery.updateId, access.familyId, access.userId)
      : [];
    // A person's private chat also learns their clock, reminders and past offers, to offer one with a button (#636).
    const reminderOffers = group === null && actor.kind === "telegram_user" && access.userId !== null
      ? await repositories.reminderOffers.load({
        familyId: access.familyId, now: turnStartedAt, telegramChatId: String(message.chat.id), telegramUserId: actor.id, userId: access.userId,
      })
      : null;
    // ...and the background tasks of this chat and topic (#519): to see a repeated request and an answer.
    const backgroundTasks = turnInterjectionMarker !== null
      ? await repositories.backgroundTasks.listForContext({ forumTopicId, telegramChatId: String(message.chat.id) })
      : [];
    // Everything the turn is shown runs on one clock.
    const timezone = await repositories.chatClock.timezoneOf({
      familyId: access.familyId, groupType: group?.type ?? null, userId: access.userId,
    });
    const deliveryAuthorization = telegramProactiveDeliveryAuthorization(decision, message);
    const pendingDeliveries = deliveryAuthorization
      ? await repositories.proactiveDeliveries.listPendingContext({
        ...deliveryAuthorization,
        applicationSessionId: appSession.id,
        now: turnStartedAt,
        timezone,
        wholeChat: privatePlace?.wholeChat === true,
      })
      : null;
    // The turn context shows the target's words when the timeline of the turn does not hold it, the
    // highlighted fragment always.
    const { quotedText: replyQuotedText, snapshot: replyTargetSnapshot } = await replyTargetForTurn({
      botUsername, conversationId: group ? null : conversation.id, message, replyToSequenceId: inboundTimeline?.replyToSequenceId ?? null,
    }, repositories.timeline);
    const preparedGroupTurnContext = inboundTimeline
      ? await repositories.groupContext.prepare({
          applicationSessionId: appSession.id,
          currentEntryId: inboundTimeline.entryId,
          currentSenderDisplayName: actor.displayName ?? telegramProfileName(message),
          currentSenderUsername: actor.username,
          currentSequence: inboundTimeline.sequenceId,
          ...(group ? {} : { conversationId: conversation.id }),
          groupId: group?.groupId ?? null,
          messageText: dispatchText,
          messageThreadId: forumTopicId,
          ...(replyQuotedText === null ? {} : { replyQuotedText }),
          ...(replyTargetSnapshot === null ? {} : { replyTargetSnapshot }),
          replyTargetUnavailable: inboundTimeline.replyTargetUnavailable,
          replyToSequenceId: inboundTimeline.replyToSequenceId,
          timezone,
          wholeChat: privatePlace?.wholeChat === true,
          ...(group ? { triggeredBy: requireGroupTurnTrigger(groupTurnTrigger) } : {}),
        })
      : null;
    if (!preparedGroupTurnContext) {
      throw new Error(
        "AGENT_CONVERSATION_TURN_CONTEXT_MISSING: Не удалось подготовить историю разговора",
      );
    }
    // Group memory is reviewed only in the background (#569): the turn leaves the unreviewed
    // messages, its own included, in the review queue and answers from the visible history.
    // A channel speaking in an external group never refreshed the people of its history.
    if (actor.kind !== "telegram_channel") {
      // The current participant was synchronized before context preparation. The rest of the visible
      // history can exceed the repository's bounded selection contract, so synchronize it in order:
      // the names and usernames the turn's profile cards show come from here.
      if (
        preparedGroupTurnContext.visibleEntryIds.length === 0 ||
        new Set(preparedGroupTurnContext.visibleEntryIds).size !== preparedGroupTurnContext.visibleEntryIds.length
      ) {
        throw new AppError(
          "AGENT_CONVERSATION_TIMELINE_SELECTION_INVALID",
          "Набор записей разговора пуст или содержит повторы",
        );
      }
      const additionalEntryIds = preparedGroupTurnContext.visibleEntryIds.filter(
        (entryId) => entryId !== inboundTimeline.entryId,
      );
      for (
        let offset = 0;
        offset < additionalEntryIds.length;
        offset += CONVERSATION_TIMELINE_SELECTION_MAX_ENTRIES
      ) {
        await repositories.conversations.syncTimelineParticipants(
          conversation.id,
          additionalEntryIds.slice(offset, offset + CONVERSATION_TIMELINE_SELECTION_MAX_ENTRIES),
        );
      }
    }
    const turnResult = buildTelegramTurnResult({
      access,
      actor,
      appSession,
      backgroundTasks,
      conversation,
      forumTopicId,
      group,
      groupTurnTrigger: group ? requireGroupTurnTrigger(groupTurnTrigger) : null,
      lazyAttachment,
      message,
      pendingDelivery: pendingDeliveries,
      profileSignals,
      profileReplyTimelineSequence: inboundTimeline.replyToSequenceId,
      plannedWakeups,
      privatePlace,
      reminderOffers,
      shownDuringTurn,
      turnInterjectionMarker,
      storedAttachments,
      timelineEntryId: inboundTimeline.entryId,
      timezone,
      turnContext: preparedGroupTurnContext,
      turnStartedAt,
    });
    if (!group) return turnResult;
    if (!turnResult?.auth) {
      throw new Error(
        "AGENT_TELEGRAM_TURN_AUTH_MISSING: Не удалось подготовить авторизацию Telegram-turn",
      );
    }

    // Dynamic tools and skills consume the same verified registration snapshot as this turn.
    return {
      ...turnResult,
      auth: {
        ...turnResult.auth,
        attributes: {
          ...turnResult.auth.attributes,
          skillAllowlist: group.skillAllowlist,
        },
      },
    };
  };
}

export const handleTelegramMessage = createTelegramMessageHandler(
  productionTelegramMessageRepositories,
);
