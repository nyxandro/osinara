/**
 * Telegram inbound handler dependency contract and production adapters.
 *
 * Exports:
 * - `TelegramMessageRepositories`: explicit repository surface consumed by authorization handling.
 * - `productionTelegramMessageRepositories`: PostgreSQL, attachment, notice, and workspace adapters.
 */
import { acquaintanceRepository } from "./acquaintance/acquaintance-repository.js";
import { deliverWelcome, type WelcomeOutcome, type WelcomeRecipient } from "./acquaintance/welcome.js";
import { backgroundTaskContextRepository } from "./background-tasks/background-task-context.js";
import type { TelegramMessage } from "../runtime/telegram/inbound.js";

import { extractAnimationStill } from "./attachments/animation-still.js";
import { downloadTelegramAttachment } from "./attachments/telegram-attachment-download.js";
import {
  telegramGroupAttachmentRepository,
  type TelegramGroupAttachmentRepository,
} from "./attachments/telegram-group-attachment-repository.js";
import {
  createTelegramWorkspaceAttachmentImporter,
  type TelegramAttachmentImport,
} from "./attachments/telegram-workspace-attachments.js";
import { chatTimezoneRepository } from "./chat-clock/chat-timezone.js";
import { conversationRepository } from "./conversation-repository.js";
import { conversationTimelineRepository } from "./conversation-timeline-repository.js";
import { familyRepository, type FamilyRepository } from "./family-repository.js";
import { profileProjectionPolicyRepository } from "./profile-projection-policy-repository.js";
import { proactiveDeliveryRepository } from "./proactive-deliveries/proactive-delivery-repository.js";
import { sessionRepository } from "./sessions/session-repository.js";
import {
  telegramGroupJournalRepository,
  type TelegramGroupJournalRepository,
} from "./telegram-group-journal-repository.js";
import {
  telegramGroupTurnContextPreparer,
  type TelegramGroupTurnContextPreparer,
} from "./telegram-group-turn-context.js";
import {
  telegramHitlApprovalRepository,
  type TelegramHitlApprovalRepository,
} from "./telegram-hitl/approval-repository.js";
import {
  productionMemoryThreadNotices,
  type MemoryThreadNoticeDeliveryRepository,
} from "./telegram-memory-thread-notice.js";
import { telegramRepository, type TelegramRepository } from "./telegram-repository.js";
import { workspaceBinaryRepository } from "./workspaces/workspace-binary-repository.js";
import { apiKeyPublisher } from "./api-keys/api-key-projection.js";
import { accessWasClosed, isFormerMember } from "./members/former-members.js";
import type { ProjectionPublisher } from "./network-access/projection-file.js";
import type {
  WorkspaceAuthorization,
  WorkspaceScope,
} from "./workspaces/workspace-repository.js";
import { memoryReviewRepository } from "./memory-review/memory-review-repository.js";
import { turnInterjectionRepository } from "./turn-interjection/turn-interjection-repository.js";
import { conversationWakeupContextRepository } from "./conversation-wakeups/conversation-wakeup-context.js";
import { reminderOfferContextRepository } from "./reminder-offers/reminder-offer-context.js";
import { privateTopicRepository } from "./private-topics/private-topic-repository.js";

export interface TelegramMessageRepositories {
  attachmentReferences: Pick<TelegramGroupAttachmentRepository, "captureReplyTarget" | "record">;
  attachments: {
    persist(input: {
      attachments: readonly TelegramMessage["attachments"][number][];
      auth: WorkspaceAuthorization;
      chatId: string;
      messageId: string;
      scope: WorkspaceScope;
    }): Promise<TelegramAttachmentImport[]>;
  };
  conversations: Pick<
    typeof conversationRepository,
    "getByChatId" | "getByGroupId" | "syncTimelineParticipants"
  >;
  threadNotices: MemoryThreadNoticeDeliveryRepository;
  profilePolicies: Pick<
    typeof profileProjectionPolicyRepository,
    "claimPendingGroupNotice" | "markGroupNoticePresented"
  >;
  /** The first message to a person just let in, and the mark that a returned one is not new (#660). */
  acquaintance: {
    endAsReturned(userId: string, now: Date): Promise<void>;
    welcome(recipient: WelcomeRecipient): Promise<WelcomeOutcome>;
  };
  /** The sandbox proxy's file of API key grants, rewritten when a removed guest comes back (#474). */
  apiKeys: Pick<ProjectionPublisher, "publish">;
  family: Pick<FamilyRepository, "claimInvitation">;
  /** Who the owner removed (#642): refused by name, and no longer recorded in the family's group. */
  formerPeople: {
    accessWasClosed(telegramUserId: string): Promise<boolean>;
    isFormerMember(telegramUserId: string, familyId: string): Promise<boolean>;
  };
  groupContext: { prepare: TelegramGroupTurnContextPreparer };
  chatClock: typeof chatTimezoneRepository;
  hitl: Pick<TelegramHitlApprovalRepository, "authorizeReply">;
  journal: Pick<TelegramGroupJournalRepository, "record">;
  memoryReview: Pick<typeof memoryReviewRepository, "observeGroupMessage">;
  proactiveDeliveries: Pick<typeof proactiveDeliveryRepository, "listPendingContext">;
  session: Pick<typeof sessionRepository, "hasRoute" | "prepareTurn">;
  telegram: TelegramRepository;
  timeline: Pick<typeof conversationTimelineRepository, "findEntry" | "recordInbound">;
  turnInterjections: Pick<typeof turnInterjectionRepository, "findDeliveredContentKind">;
  backgroundTasks: Pick<typeof backgroundTaskContextRepository, "listForContext">;
  conversationWakeups: Pick<typeof conversationWakeupContextRepository, "listPlanned">;
  reminderOffers: Pick<typeof reminderOfferContextRepository, "load">;
  privateTopics: Pick<typeof privateTopicRepository, "findByThread" | "isEnabled">;
}

// Production wiring stays separate from authorization flow so tests can replace every side effect.
export const productionTelegramMessageRepositories = {
  acquaintance: { endAsReturned: acquaintanceRepository.endAsReturned, welcome: (recipient) => deliverWelcome(recipient) },
  chatClock: chatTimezoneRepository,
  attachmentReferences: telegramGroupAttachmentRepository,
  attachments: createTelegramWorkspaceAttachmentImporter({
    download: downloadTelegramAttachment,
    extractAnimationStill,
    writeBinary: workspaceBinaryRepository.writeBinary,
  }),
  conversations: conversationRepository,
  profilePolicies: profileProjectionPolicyRepository,
  apiKeys: apiKeyPublisher,
  family: familyRepository,
  formerPeople: { accessWasClosed, isFormerMember: (telegramUserId, familyId) => isFormerMember(telegramUserId, familyId) },
  groupContext: { prepare: telegramGroupTurnContextPreparer },
  hitl: telegramHitlApprovalRepository,
  journal: telegramGroupJournalRepository,
  memoryReview: memoryReviewRepository,
  proactiveDeliveries: proactiveDeliveryRepository,
  session: sessionRepository,
  telegram: telegramRepository,
  timeline: conversationTimelineRepository,
  threadNotices: productionMemoryThreadNotices,
  turnInterjections: turnInterjectionRepository,
  backgroundTasks: backgroundTaskContextRepository,
  conversationWakeups: conversationWakeupContextRepository,
  reminderOffers: reminderOfferContextRepository,
  privateTopics: privateTopicRepository,
} satisfies TelegramMessageRepositories;
