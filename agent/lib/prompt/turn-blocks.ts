/**
 * Turn-scoped prompt block resolution.
 *
 * Exports:
 * - `TurnBlockContext`: the minimal resolve context a block resolver reads.
 * - `createModeBlockResolver` / `resolveModeBlock`: verified mode rulebook for the current turn.
 * - `createReactionSetBlockResolver` / `resolveReactionSetBlock`: reaction set announced in history.
 * - `MemoryTurnBlocks`: the turn's own memory block and the profile card it writes into history.
 * - `createMemoryBlockResolver` / `resolveMemoryBlock`: authorized long-term memory records and the
 *   people of the turn, wrapped in the payload markers, plus the profile card; a memory service
 *   notice is returned unwrapped.
 * - `createPreferenceBlockResolver` / `resolvePreferenceBlock`: the chat notes, or a notice that
 *   they could not be read.
 *
 * Key constructs:
 * - Turn blocks are resolved anew on each turn, so a selection never outlives its turn. Explicit unavailable blocks
 *   explain known failures to the model; `null` is used only when no context is needed.
 * - The profile card is the exception: it stays in history, so its facts are not sent again while a
 *   card there still holds them (`turn-profile.ts`).
 */
import type { SessionAuth } from "../../runtime/context.js";
import { EMPTY_DELIVERY_MARKER } from "../../runtime/turn/step-history.js";
import type { ModelMessage } from "ai";
import { isPrivateQuestionSession } from "../private-questions/private-question-session.js";
import { withPrivateQuestionRules } from "./private-question-fragments.js";

import {
  requireBehaviorPreferenceReadAuthorization,
  type BehaviorPreferenceReadAuthorization,
} from "../behavior-preference-context.js";
import {
  buildBehaviorPreferenceInstructions,
  type ChatOperationalPrompt,
} from "../behavior-preferences.js";
import { behaviorPreferenceRepository } from "../behavior-preference-repository.js";
import { resolveConversationEnvironment } from "../conversation-environment.js";
import { isFamilyOwner } from "../family-context.js";
import { guestPolicyFor, type SessionGuest } from "../guests/guest-policy.js";
import {
  requireMemoryAuthorization,
  type MemoryAuthorization,
} from "../memory-context.js";
import {
  formatRetrievedMemoryInstructions,
  memoryRetrievalQuery,
  recordOfferedMemories,
  retrieveMemoryTurnContext,
  type MemoryRetrievalDiagnostics,
  type MemoryTurnContext,
} from "../memory-retrieval.js";
import type { ModelMemory } from "../model-memory.js";
import { isOpenGroupChat } from "../open-group.js";
import {
  memoryQueryContextRepository,
  memoryTurnQueryContext,
  type MemoryQueryContextSource,
} from "../memory-query-context.js";
import { memoryShowJournal, type MemorySelectionWindow } from "../memory-show-journal.js";
import {
  MemoryContextFailure, memoryFailureCode, recordMemoryContextIncident,
  type MemoryContextIncident, type MemoryContextPhase,
} from "../memory-context-failure.js";
import {
  memorySelectionMetrics,
  offeredMemoryEvidence,
  type OfferedMemoryEvidence,
} from "../memory-observability.js";
import { profileViewRepository } from "../profile-view-repository.js";
import type { CreateProfileViewInput, ProfileView } from "../profile-view.js";
import { isTelegramChannelSession } from "../telegram-session-actor.js";
import {
  TELEGRAM_REACTION_POLICY_TTL_MILLISECONDS,
  type TelegramReactionPolicy,
} from "../telegram-reaction-policy.js";
import { resolveChatReactions } from "../telegram-reaction-set.js";
import {
  announcesReactionSet,
  formatReactionSetAnnouncement,
} from "../telegram-reaction-announcement.js";
import { telegramReactionPolicyRepository } from "../telegram-reaction-policy-repository.js";
import { loadCurrentExternalGroupCapabilities } from "../tool-policy/external-group-live-policy.js";
import type { ExternalGroupToolName } from "../tool-policy/group-tool-catalog.js";
import {
  resolveExternalGroupPolicyIdentity,
  resolveExternalGroupToolPolicy,
} from "../tool-policy/external-group-policy.js";
import { scheduledGroupHistoryAccess } from "../agent-schedules/scheduled-group-history-context.js";
import { isScheduledSession } from "../agent-schedules/scheduled-session.js";
import type { GuestModeFacts } from "./guest-fragments.js";
import { modeInstructions } from "./mode-instructions.js";
import { applyTurnMemoryBudget } from "./turn-memory-budget.js";
import { formatTurnMemoryContext } from "./turn-memory-context.js";
import { resolveTurnProfile } from "./turn-profile.js";
import { isRestrictedChildTurn } from "../restricted-child-turn.js";

export interface TurnBlockContext {
  readonly channel?: { readonly kind?: string };
  readonly messages: readonly ModelMessage[];
  readonly session: {
    readonly auth: SessionAuth;
    readonly id: string;
    readonly parent?: unknown;
  };
}

type CapabilityLoader = (identity: {
  familyId: string;
  groupId: string;
}) => Promise<ReadonlySet<ExternalGroupToolName>>;
type ReactionPolicyLoader = (telegramChatId: string) => Promise<TelegramReactionPolicy | null>;

interface EffectiveExternalCapabilities {
  capabilities: ReadonlySet<ExternalGroupToolName>;
  includeApplicationCore: boolean;
}

/** Strangers may read a group whose mode is unknown, so there the turn ends in silence; the cause is logged. */
function modeUnavailableBlock(auth: SessionAuth): string {
  const chatId = (auth.current ?? auth.initiator)?.attributes.telegramChatId;
  const answer = typeof chatId === "string" && isOpenGroupChat(auth, chatId)
    ? `Return exactly the line \`${EMPTY_DELIVERY_MARKER}\` and nothing else.`
    : "Answer the user with exactly one message: AGENT_CONVERSATION_ENVIRONMENT_INVALID: Не удалось определить режим текущего чата. Отправьте сообщение ещё раз. Then stop.";
  return `
<current_conversation_environment>
# The mode of the current chat is not determined

The capabilities of this chat could not be confirmed. Do not use memory, the workspace, credentials, tools or integrations, and do not perform any actions.

${answer}
</current_conversation_environment>
`.trim();
}

const MEMORY_UNAVAILABLE_BLOCK = [
  "AGENT_MEMORY_UNAVAILABLE: Long-term memory is unavailable in this turn.",
  "Do not claim that you checked memory and do not conclude that there are no records.",
  "Continue the original task in the parts that do not depend on memory. This service block is not a new request.",
  "For the parts that need memory, state the specific limitation: the needed facts cannot be checked right now. Do not invent them and do not declare the task fully completed.",
].join(" ");

export interface MemoryTurnBlocks {
  /** Retrieved records, threads and the people of the turn, or a notice; lives in this turn only. */
  memory: string | null;
  /** New and withdrawn facts about the turn's people, written into history as a user-role message. */
  profileCard: string | null;
}

const NO_MEMORY_BLOCKS: MemoryTurnBlocks = { memory: null, profileCard: null };

const CHAT_NOTES_UNAVAILABLE_BLOCK = [
  "AGENT_CHAT_NOTES_UNAVAILABLE: The notes of this chat could not be read in this turn.",
  "Do not assume they are empty and do not change them now; continue the task without them.",
].join(" ");

function logBlockFailure(code: string, error: unknown): void {
  // Prompt assembly must not fail the turn, so the cause stays in logs with a stable code.
  console.error(JSON.stringify({
    code,
    error: error instanceof Error ? error.message : String(error),
  }));
}

async function effectiveExternalCapabilities(
  auth: SessionAuth,
  loadCapabilities: CapabilityLoader,
): Promise<EffectiveExternalCapabilities> {
  const policy = resolveExternalGroupToolPolicy(auth);
  if (!policy.restricted) return { capabilities: new Set(), includeApplicationCore: false };
  const identity = resolveExternalGroupPolicyIdentity(auth);
  if (!identity) return { capabilities: new Set(), includeApplicationCore: false };

  // An unavailable policy lookup must describe no capability at all, matching the fail-closed
  // execution boundary, instead of leaving the previous turn's wider guidance in place.
  let current: ReadonlySet<ExternalGroupToolName>;
  try {
    current = await loadCapabilities(identity);
  } catch (error) {
    logBlockFailure("AGENT_GROUP_CAPABILITY_LOOKUP_FAILED", error);
    return { capabilities: new Set(), includeApplicationCore: false };
  }
  const capabilities = new Set([...policy.allowed].filter((capability) => current.has(capability)));
  // As the tool surface does (`agent/tools/capabilities.ts`): a group's scenario speaks when the group may (#480).
  if (isScheduledSession({ session: { auth } }) && current.has("send_voice_message")) capabilities.add("send_voice_message");
  return { capabilities, includeApplicationCore: true };
}

function verifiedTelegramChatId(auth: SessionAuth): string | null {
  const chatId = auth.current?.attributes.telegramChatId;
  return typeof chatId === "string" && chatId.length > 0 ? chatId : null;
}

type GuestLoader = (auth: SessionAuth) => Promise<SessionGuest | null>;

export function createModeBlockResolver(dependencies: {
  loadCapabilities: CapabilityLoader;
  loadGuest: GuestLoader;
  loadReactionPolicy: ReactionPolicyLoader;
}) {
  const resolveMode = createConversationModeBlockResolver(dependencies);
  return async function resolve(ctx: TurnBlockContext): Promise<string> {
    const rules = await resolveMode(ctx);
    if (!isPrivateQuestionSession(ctx)) return rules;
    return withPrivateQuestionRules(rules, ctx.session.auth.current?.attributes.groupType === "family_private" ? "family" : "external");
  };
}

/**
 * What the owner turned off for the guest whose chat this is (#471) and gave them (#474); undefined for anyone else. A removed guest's
 * run, or limits that cannot be read, leave the chat without a determined mode, as its tool surface is empty.
 */
async function guestModeFacts(auth: SessionAuth, loadGuest: GuestLoader): Promise<GuestModeFacts | undefined | null> {
  if (isFamilyOwner(auth)) return undefined;
  try {
    const guest = await loadGuest(auth);
    if (guest === null) return undefined;
    if (!guest.policy.active) return null;
    return {
      disabledSkills: [...guest.policy.disabledSkills].sort(),
      disabledTools: [...guest.policy.disabledTools].sort(),
      grantedApiKeys: [...guest.policy.grantedApiKeys].sort(),
      grantedSkills: [...guest.policy.grantedSkills].sort(),
    };
  } catch (error) {
    logBlockFailure("AGENT_GUEST_POLICY_LOOKUP_FAILED", error);
    return null;
  }
}

function createConversationModeBlockResolver(dependencies: {
  loadCapabilities: CapabilityLoader;
  loadGuest: GuestLoader;
  loadReactionPolicy: ReactionPolicyLoader;
}) {
  return async function resolve(ctx: TurnBlockContext): Promise<string> {
    let environment: ReturnType<typeof resolveConversationEnvironment>;
    try {
      environment = resolveConversationEnvironment(ctx.session.auth);
    } catch (error) {
      logBlockFailure("AGENT_CONVERSATION_ENVIRONMENT_INVALID", error);
      return modeUnavailableBlock(ctx.session.auth);
    }
    // A private question (#467) delivers nothing to the chat itself, like a scheduled run, but it is no
    // scenario and sends nothing besides its answer (#480).
    const privateQuestion = isPrivateQuestionSession(ctx);
    const scheduledRun = isScheduledSession(ctx) || privateQuestion;
    // A child answers its parent through the `agent` tool result, never the chat itself.
    const subagentTurn = ctx.channel?.kind === "subagent" || isRestrictedChildTurn(ctx.session);
    // A scheduled run has no inbound message to react to, and a channel-authored turn keeps its
    // text-only surface, so neither one requests a reaction policy.
    const reactionsPossible = !scheduledRun && !isTelegramChannelSession(ctx.session.auth);
    let reactions: readonly string[] | null = null;
    const telegramChatId = reactionsPossible ? verifiedTelegramChatId(ctx.session.auth) : null;
    if (telegramChatId !== null) {
      try {
        reactions = resolveChatReactions(await dependencies.loadReactionPolicy(telegramChatId));
      } catch (error) {
        logBlockFailure("AGENT_TELEGRAM_REACTION_POLICY_LOOKUP_FAILED", error);
      }
    }
    if (environment === "private") {
      const guest = await guestModeFacts(ctx.session.auth, dependencies.loadGuest);
      if (guest === null) return modeUnavailableBlock(ctx.session.auth);
      return modeInstructions({
        environment,
        ...(guest === undefined ? {} : { guest }),
        owner: isFamilyOwner(ctx.session.auth),
        privateQuestion,
        reactions,
        scheduledRun,
        subagentTurn,
      });
    }
    if (environment === "family") {
      return modeInstructions({ environment, privateQuestion, reactions, scheduledRun, subagentTurn });
    }

    // Channel-authored turns can receive text only. Keep prompt instructions aligned with the
    // descriptor-absent execution surface without consulting grants owned by human participants.
    if (isTelegramChannelSession(ctx.session.auth)) {
      return modeInstructions({
        capabilities: new Set(),
        channelAuthored: true,
        environment: "external",
        includeApplicationCore: false,
        privateQuestion,
        reactions,
        scheduledRun,
        subagentTurn,
      });
    }

    const effective = await effectiveExternalCapabilities(
      ctx.session.auth,
      dependencies.loadCapabilities,
    );
    return modeInstructions({
      capabilities: effective.capabilities,
      environment: "external",
      includeApplicationCore: effective.includeApplicationCore,
      privateQuestion,
      reactions,
      scheduledHistory: effective.includeApplicationCore &&
        scheduledGroupHistoryAccess(ctx.session.auth) !== null,
      scheduledRun,
      subagentTurn,
    });
  };
}

export function createReactionSetBlockResolver(dependencies: {
  loadReactionPolicy: ReactionPolicyLoader;
}) {
  return async function resolve(ctx: TurnBlockContext): Promise<string | null> {
    // A scheduled run has no message to react to, a channel-authored turn stays text-only, and a private
    // question (#467) answers with text only.
    if (isScheduledSession(ctx) || isTelegramChannelSession(ctx.session.auth) || isPrivateQuestionSession(ctx)) return null;
    const telegramChatId = verifiedTelegramChatId(ctx.session.auth);
    if (telegramChatId === null) return null;

    let policy: TelegramReactionPolicy | null = null;
    try {
      policy = await dependencies.loadReactionPolicy(telegramChatId);
    } catch (error) {
      logBlockFailure("AGENT_TELEGRAM_REACTION_POLICY_LOOKUP_FAILED", error);
      return null;
    }
    const reactions = resolveChatReactions(policy);
    if (reactions === null) return null;

    // Absence is the only trigger: a changed set renders a different message, and compaction that
    // replaced the old announcement also removes it.
    const announcement = formatReactionSetAnnouncement(reactions);
    return announcesReactionSet(ctx.messages, announcement) ? null : announcement;
  };
}

export function createMemoryBlockResolver(dependencies: {
  reportFailure: (incident: MemoryContextIncident) => Promise<void>;
  authorize: (ctx: TurnBlockContext) => MemoryAuthorization;
  createProfile: (auth: MemoryAuthorization, input: CreateProfileViewInput) => Promise<ProfileView>;
  openSelectionWindow: (conversationId: string, agentSessionId: string, turnId: string) => Promise<number>;
  recordOffered: (
    window: MemorySelectionWindow | null,
    context: MemoryTurnContext,
    offered: readonly ModelMemory[],
    shownElsewhereRefs: readonly string[],
  ) => Promise<void>;
  /** Which facts that profile cards in history assert are still readable in this conversation. */
  readableMemoryRefs: (
    auth: MemoryAuthorization,
    conversationId: string,
    memoryRefs: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  /** The conversation's journal, read for what a referring message points at (`memory-query-context.ts`). */
  queryContext: MemoryQueryContextSource;
  retrieve: (
    auth: MemoryAuthorization,
    query: string,
    window: MemorySelectionWindow | null,
    conversationContext: string | null,
  ) => Promise<MemoryTurnContext>;
}) {
  return async function resolve(ctx: TurnBlockContext, turnId: string): Promise<MemoryTurnBlocks> {
    const started = performance.now();
    let outcome = "skipped";
    let memories: number | null = null;
    let diagnostics: MemoryRetrievalDiagnostics | null = null;
    let selection = memorySelectionMetrics(null);
    let memoryEvidence: OfferedMemoryEvidence[] | null = null;
    // Usage can be counted only for a selection the show journal holds: the counter accepts a
    // named record only if this turn's journal shows it, and a turn without a window writes none.
    let usageTracked: boolean | null = null;
    let profileCharacters: number | null = null;
    let profileLeftOutClaims: number | null = null;
    let profileWithdrawnClaims: number | null = null;
    let droppedMemories: number | null = null;
    let offeredMemories: number | null = null;
    let profileMemoryRefs: string[] | null = null;
    let threadRefs: string[] | null = null;
    let threadCharacters: number | null = null;
    let phase: MemoryContextPhase = "authorization";
    let causeCode: string | null = null;
    let queryContext: "previous" | "reply" | null = null;
    try {
      const authorization = dependencies.authorize(ctx);
      phase = "query";
      const delegated = ctx.channel?.kind === "subagent" || isRestrictedChildTurn(ctx.session);
      const query = memoryRetrievalQuery(ctx.session.auth, ctx.messages, delegated);
      if (query === null) return NO_MEMORY_BLOCKS;
      // A child's task text is its own request, not a message of the conversation.
      const borrowed = delegated ? null : await memoryTurnQueryContext(dependencies.queryContext, ctx.session.auth, ctx.messages, query);
      queryContext = borrowed?.kind ?? null;
      phase = "retrieval";
      // The window exists only where there is a conversation to remember inside; a scheduled run
      // has none, and then the selection behaves as it always did. A turn is identified by its
      // session together with its id: older sessions number turns inside the session, so `turn_0`
      // comes round again inside one long conversation.
      //
      // A delegated child inherits the parent's verified auth, conversation included, but it is
      // not a turn of the conversation: it runs inside one. Giving it a window would let its work
      // hide records from the person's next question and would spend turn numbers nobody spoke in.
      // A private question (#467) is not a turn of the group's conversation either: what it was shown must not
      // hide records from the group's next public answers, nor take the group's turn numbers.
      const conversationId = delegated || isPrivateQuestionSession(ctx)
        ? undefined
        : ctx.session.auth.current?.attributes.telegramConversationId;
      const window = typeof conversationId === "string"
        ? {
          conversationId,
          agentSessionId: ctx.session.id,
          turnId,
          turnOrdinal: await dependencies.openSelectionWindow(
            conversationId, ctx.session.id, turnId,
          ),
        }
        : null;
      usageTracked = window !== null;
      const context = await dependencies.retrieve(authorization, query, window, borrowed?.text ?? null);
      memories = context.memories.length;
      diagnostics = context.diagnostics;
      outcome = "succeeded";
      phase = "profile";
      const profile = await resolveTurnProfile({
        authorization,
        createProfile: dependencies.createProfile,
        messages: ctx.messages,
        profileInput: telegramProfileInput(ctx, turnId),
        readableMemoryRefs: dependencies.readableMemoryRefs,
        turnOrdinal: window?.turnOrdinal ?? null,
      });
      profileCharacters = profile.characters;
      profileLeftOutClaims = profile.claimsInContext;
      profileWithdrawnClaims = profile.withdrawnClaims;
      profileMemoryRefs = profile.memoryRefs;
      threadRefs = context.threads.threads.map((thread) => thread.threadRef);
      threadCharacters = JSON.stringify(context.threads).length;
      // The block is the one part of the request the model recomputes every message, so its total
      // size is bounded here. The budget measures what the model will actually receive: each
      // candidate goes through the same formatter, wrapper and escaping included.
      //
      // Only retrieved data carries the payload markers. The unavailable notice below is a rule
      // about behaviour, so it stays unwrapped and keeps its place in the instruction prefix.
      const renderBlock = (memories: readonly ModelMemory[]) => formatTurnMemoryContext([
        ...(profile.context === null ? [] : [profile.context]),
        formatRetrievedMemoryInstructions(
          memories, context.threads, context.diagnostics.semanticBranchAvailable,
        ),
      ].join("\n\n"));
      const budget = applyTurnMemoryBudget({ memories: context.memories, render: renderBlock });
      droppedMemories = budget.droppedMemories;
      offeredMemories = budget.memories.length;
      selection = memorySelectionMetrics(budget.memories);
      memoryEvidence = offeredMemoryEvidence(budget.memories, context.rankingByMemoryRef);
      // The journal hears about the selection only now: a record the budget dropped was never put
      // in front of the model, and writing it down would hide it from the next turns.
      phase = "journal";
      await dependencies.recordOffered(window, context, budget.memories, profileMemoryRefs);
      phase = "format";
      const block = renderBlock(budget.memories);
      if (budget.overBudget) {
        // Not trimming any more: the profile and threads filled the ceiling by themselves, so the
        // block ships over budget with the best match kept. Their own limits count rendered text
        // while this one counts the assembled block, which is how they can outgrow it.
        console.warn(JSON.stringify({
          code: "AGENT_MEMORY_TURN_BLOCK_OVER_BUDGET", blockCharacters: block.length,
          droppedMemories, offeredMemories, threadCharacters,
          profileBlockCharacters: profile.context?.length ?? 0,
          sessionId: ctx.session.id, turnId,
        }));
      }
      return { memory: block, profileCard: profile.card };
    } catch (error) {
      outcome = "failed";
      if (error instanceof MemoryContextFailure) phase = error.phase;
      causeCode = memoryFailureCode(error);
      const attributes = ctx.session.auth.current?.attributes;
      const incident: MemoryContextIncident = {
        causeCode, phase, sessionId: ctx.session.id, turnId,
        runId: typeof attributes?.scheduledRunId === "string" ? attributes.scheduledRunId : null,
        scheduleId: typeof attributes?.scheduleId === "string" ? attributes.scheduleId : null,
      };
      console.error(JSON.stringify({ code: "AGENT_MEMORY_UNAVAILABLE", ...incident,
        errorName: error instanceof Error ? error.name : "UnknownError" }));
      try {
        await dependencies.reportFailure(incident);
      } catch (recordError) {
        // A failed incident store must not turn a known memory outage into loss of the user task.
        console.error(JSON.stringify({ code: "AGENT_MEMORY_INCIDENT_RECORD_FAILED",
          sessionId: ctx.session.id, turnId, causeCode: memoryFailureCode(recordError) }));
      }
      return { memory: MEMORY_UNAVAILABLE_BLOCK, profileCard: null };
    } finally {
      console.info(JSON.stringify({ code: "AGENT_MEMORY_RETRIEVAL_METRICS", sessionId: ctx.session.id,
        turnId, outcome, memories, offeredMemories, droppedMemories, queryContext, ...selection, memoryEvidence,
        usageTracked, ...diagnostics,
        profileCharacters, profileLeftOutClaims, profileWithdrawnClaims, profileMemoryRefs,
        threadRefs, threadCharacters, failurePhase: outcome === "failed" ? phase : null, causeCode,
        durationMs: Math.round(performance.now() - started) }));
    }
  };
}

function telegramProfileInput(
  ctx: TurnBlockContext,
  turnId: string,
): Omit<CreateProfileViewInput, "inContextMemoryRefs"> | null {
  if (isTelegramChannelSession(ctx.session.auth)) return null;
  const attributes = ctx.session.auth.current?.attributes;
  const conversationId = attributes?.telegramConversationId;
  if (typeof conversationId !== "string") return null;
  if (!attributes) return null;
  const currentTelegramUserId = attributes.telegramUserId;
  const turnStartedAt = attributes.telegramTurnStartedAt;
  const mentions = attributes.telegramProfileMentionUserIds;
  if (typeof currentTelegramUserId !== "string" || typeof turnStartedAt !== "string" ||
    (mentions !== undefined && !Array.isArray(mentions))) {
    throw new Error(
      "AGENT_PROFILE_TURN_CONTEXT_INVALID: Не удалось проверить данные текущего Telegram-профиля",
    );
  }
  const now = new Date(turnStartedAt);
  if (Number.isNaN(now.getTime())) {
    throw new Error("AGENT_PROFILE_TURN_CONTEXT_INVALID: Некорректно время текущего Telegram-хода");
  }
  const replyTelegramUserId = attributes.telegramProfileReplyUserId;
  const replyTimelineSequence = attributes.telegramProfileReplyTimelineSequence;
  if ((replyTelegramUserId !== undefined && typeof replyTelegramUserId !== "string") ||
    (replyTimelineSequence !== undefined && typeof replyTimelineSequence !== "string")) {
    throw new Error(
      "AGENT_PROFILE_TURN_CONTEXT_INVALID: Некорректен проверенный сигнал Telegram-профиля",
    );
  }
  return {
    conversationId,
    currentTelegramUserId,
    explicitMentionTelegramUserIds: mentions === undefined ? [] : [...mentions],
    now,
    provenance: { sessionId: ctx.session.id, turnId },
    replyTelegramUserId: replyTelegramUserId ?? null,
    ...(replyTimelineSequence === undefined ? {} : { replyTimelineSequence }),
  };
}

export function createPreferenceBlockResolver(dependencies: {
  authorize: (ctx: TurnBlockContext) => BehaviorPreferenceReadAuthorization;
  get: (auth: BehaviorPreferenceReadAuthorization) => Promise<ChatOperationalPrompt>;
}) {
  return async function resolve(ctx: TurnBlockContext): Promise<string | null> {
    try {
      const authorization = dependencies.authorize(ctx);
      return buildBehaviorPreferenceInstructions(await dependencies.get(authorization));
    } catch (error) {
      // The notes hold current circumstances and open matters, so a turn without them is told so.
      logBlockFailure("AGENT_BEHAVIOR_PREFERENCE_UNAVAILABLE", error);
      return CHAT_NOTES_UNAVAILABLE_BLOCK;
    }
  };
}

const reactionPolicyLoader: ReactionPolicyLoader = async (telegramChatId) => {
  const cached = await telegramReactionPolicyRepository.read(telegramChatId);
  if (cached === null) return null;
  // Past the refresh window the record proves only that getChat keeps failing, so the prompt
  // must not describe a reaction set an administrator may have already changed.
  const age = Date.now() - cached.fetchedAt.getTime();
  if (age >= TELEGRAM_REACTION_POLICY_TTL_MILLISECONDS) return null;
  return { allowsAll: cached.allowsAll, emoji: cached.emoji };
};

export const resolveModeBlock = createModeBlockResolver({
  loadCapabilities: loadCurrentExternalGroupCapabilities,
  loadGuest: guestPolicyFor,
  loadReactionPolicy: reactionPolicyLoader,
});

export const resolveReactionSetBlock = createReactionSetBlockResolver({
  loadReactionPolicy: reactionPolicyLoader,
});

export const resolveMemoryBlock = createMemoryBlockResolver({
  reportFailure: recordMemoryContextIncident,
  authorize: requireMemoryAuthorization,
  createProfile: profileViewRepository.create,
  openSelectionWindow: memoryShowJournal.openTurn,
  recordOffered: recordOfferedMemories,
  queryContext: memoryQueryContextRepository,
  readableMemoryRefs: profileViewRepository.readableMemoryRefs,
  retrieve: retrieveMemoryTurnContext,
});

export const resolvePreferenceBlock = createPreferenceBlockResolver({
  authorize: requireBehaviorPreferenceReadAuthorization,
  get: behaviorPreferenceRepository.get,
});
