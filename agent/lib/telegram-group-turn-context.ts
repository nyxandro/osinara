/**
 * Durable model input for one Telegram group turn.
 *
 * Exports:
 * - `TelegramGroupTurnContextPreparer`: injectable bootstrap/incremental context contract.
 * - `createTelegramGroupTurnContextPreparer`: composes timeline and session cursor repositories.
 * - `telegramGroupTurnContextPreparer`: production context preparer.
 * - `currentTelegramMessageText`: reads the addressed message back out of the durable envelope.
 * - `currentTelegramMessageReply`: what the envelope says the message answers, for the memory search.
 *
 * Key constructs:
 * - A reply target is named by its number while the timeline of this turn holds it. Any other comes with its words
 *   (#634): a private chat's earlier messages live in the session's history, which has no numbers, so without the
 *   words the agent could not tell which of them was meant. Whose words those are: `telegram-reply-target.ts`.
 * - The target's words and the highlighted fragment never cost the turn its message. The first words of a
 *   target the journal knows, enough to tell which message is meant, are kept beside the timeline; the rest takes only
 *   what the timeline leaves, since entries pushed out are not shown to this session again. A target the journal does
 *   not know, such as a linked channel's post, keeps all its words first: nothing else can bring them.
 */
import {
  TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS,
  TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES,
} from "../config.js";
import { AppError } from "./app-error.js";
import { conversationTimelineRepository } from "./conversation-timeline-repository.js";
import { escapeUntrustedContextJson } from "./untrusted-context-json.js";
import { groupTimelineCursorRepository } from "./sessions/group-timeline-cursor-repository.js";
import {
  selectTelegramGroupJournalContext,
  type TelegramGroupJournalEntry,
} from "./telegram-group-journal-context.js";
import {
  telegramGroupJournalRepository,
  type TelegramGroupJournalRepository,
} from "./telegram-group-journal-repository.js";
import type { TelegramGroupTurnTrigger } from "./telegram-message-policy.js";
import { journalReplyTarget, shortenedReplyTarget, type TelegramReplyTargetSnapshot } from "./telegram-reply-target-snapshot.js";

interface PrepareTelegramGroupTurnContextInput {
  applicationSessionId: string;
  currentEntryId: string;
  currentSenderDisplayName: string;
  currentSenderUsername: string | null;
  currentSequence: string;
  conversationId?: string;
  groupId: string | null;
  messageText: string;
  messageThreadId: string | null;
  /** Exact fragment of the reply target the author highlighted in Telegram, when they did. */
  replyQuotedText?: string | null;
  /** The reply target's words, shown when the timeline does not hold the target. */
  replyTargetSnapshot?: TelegramReplyTargetSnapshot | null;
  replyTargetUnavailable: boolean;
  replyToSequenceId: string | null;
  /** The chat's clock (`chatTimezone`); null while it is unknown. */
  timezone: string | null;
  /** Of a private chat: the turn also sees messages of its topics, because the chat does not use them now (#644). */
  wholeChat?: boolean;
  /** Required for a group turn and forbidden for a private chat, which is direct by definition. */
  triggeredBy?: TelegramGroupTurnTrigger;
}

interface TelegramGroupTurnContextDependencies {
  journal: Pick<TelegramGroupJournalRepository, "listIncremental" | "listRecent">;
  timeline?: Pick<typeof conversationTimelineRepository, "listIncremental" | "listRecent">;
  sessions: Pick<typeof groupTimelineCursorRepository, "currentGroupTimelineCursor">;
}

export interface PreparedTelegramGroupTurnContext {
  cursorSequence: string;
  durableMessage: string;
  omittedBeforeSequence: string | null;
  visibleEntryIds: string[];
  visibleTimelineEntries: TelegramGroupJournalEntry[];
  currentMessageEnvelope: string;
}

export type TelegramGroupTurnContextPreparer = (
  input: PrepareTelegramGroupTurnContextInput,
) => Promise<PreparedTelegramGroupTurnContext>;

const CURRENT_MESSAGE_OPEN_TAG = "<current_telegram_message>";
const CURRENT_MESSAGE_CLOSE_TAG = "</current_telegram_message>";
const TURN_MESSAGE_ERROR_CODE = "AGENT_TELEGRAM_TURN_MESSAGE_INVALID";
const CURRENT_TIMELINE_ENTRY_COUNT = 1;
const TIMELINE_SEPARATOR = "\n\n";
// Enough to tell which message is meant even when the new entries need the rest of the turn.
const REPLY_TARGET_FIRST_CHARACTERS = 1_000;

function turnMessageError(reason: string, detail?: string): AppError {
  // The exact failure stays in logs; the caller only needs the stable contract error.
  console.error(JSON.stringify({
    code: TURN_MESSAGE_ERROR_CODE,
    reason,
    ...(detail === undefined ? {} : { detail }),
  }));
  return new AppError(
    TURN_MESSAGE_ERROR_CODE,
    "Не удалось прочитать текущее сообщение группы. Отправьте сообщение ещё раз",
  );
}

function currentTelegramMessageEnvelope(
  input: Pick<
    PrepareTelegramGroupTurnContextInput,
    | "currentSenderDisplayName"
    | "currentSenderUsername"
    | "currentSequence"
    | "messageText"
    | "replyQuotedText"
    | "replyTargetSnapshot"
    | "replyTargetUnavailable"
    | "replyToSequenceId"
    | "triggeredBy"
  >,
  inlineReply?: TelegramGroupJournalEntry,
): string {
  const snapshotConflict = input.replyTargetSnapshot !== null &&
    input.replyTargetSnapshot !== undefined &&
    (!input.replyTargetUnavailable || input.replyToSequenceId !== null);
  if ((input.replyTargetUnavailable && input.replyToSequenceId !== null) || snapshotConflict) {
    throw turnMessageError("reply_metadata_conflict");
  }
  if (inlineReply && inlineReply.sequenceId !== input.replyToSequenceId) {
    throw turnMessageError("inline_reply_identity_conflict");
  }
  // The exact envelope is retained as trusted composition metadata without Telegram identifiers.
  const currentMessage = escapeUntrustedContextJson({
    sourceSequence: input.currentSequence,
    ...(input.triggeredBy === undefined ? {} : { triggeredBy: input.triggeredBy }),
    senderDisplayName: input.currentSenderDisplayName,
    senderUsername: input.currentSenderUsername,
    ...(input.replyTargetSnapshot
      ? { replyTargetSnapshot: input.replyTargetSnapshot }
      : input.replyTargetUnavailable
        ? { replyTargetUnavailable: true }
        : {}),
    ...(input.replyToSequenceId === null ? {} : { replyToSequenceId: input.replyToSequenceId }),
    ...(inlineReply ? { replyTo: {
      senderKind: inlineReply.actorKind,
      senderDisplayName: inlineReply.senderDisplayName,
      text: inlineReply.contentText,
    } } : {}),
    ...(input.replyQuotedText ? { replyQuotedText: input.replyQuotedText } : {}),
    text: input.messageText,
  });
  return `${CURRENT_MESSAGE_OPEN_TAG}\n${currentMessage}\n${CURRENT_MESSAGE_CLOSE_TAG}`;
}

function composeTelegramTurnMessage(
  timeline: string | null,
  currentMessageEnvelope: string,
): string {
  return timeline === null ? currentMessageEnvelope : `${timeline}${TIMELINE_SEPARATOR}${currentMessageEnvelope}`;
}

/**
 * Reads the addressed message text back out of an envelope this module produced. Participant text
 * inside the envelope has its markup escaped, so the delimiters are unambiguous and a malformed
 * payload means the durable turn input is corrupt rather than merely unusual.
 */
export function currentTelegramMessageText(durableMessage: string): string {
  const text = (parseCurrentTelegramMessage(durableMessage) as { text?: unknown } | null)?.text;
  if (typeof text !== "string") throw turnMessageError("text_missing");
  return text;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** The replied text the envelope carries (a quoted fragment, the inline target or its snapshot) and the target's number. */
export function currentTelegramMessageReply(durableMessage: string): {
  replyTargetUnavailable: boolean;
  replyText: string | null;
  replyToSequenceId: string | null;
  sourceSequence: string | null;
} {
  const envelope = parseCurrentTelegramMessage(durableMessage) as Record<string, unknown> | null;
  const inline = envelope?.replyTo as { text?: unknown } | undefined;
  const snapshot = envelope?.replyTargetSnapshot as { contentText?: unknown } | undefined;
  return {
    replyTargetUnavailable: envelope?.replyTargetUnavailable === true,
    replyText: optionalString(envelope?.replyQuotedText) ?? optionalString(inline?.text) ?? optionalString(snapshot?.contentText),
    replyToSequenceId: optionalString(envelope?.replyToSequenceId),
    sourceSequence: optionalString(envelope?.sourceSequence),
  };
}

function parseCurrentTelegramMessage(durableMessage: string): unknown {
  const opening = durableMessage.lastIndexOf(CURRENT_MESSAGE_OPEN_TAG);
  const closing = durableMessage.lastIndexOf(CURRENT_MESSAGE_CLOSE_TAG);
  if (opening < 0 || closing <= opening) throw turnMessageError("envelope_missing");

  const payload = durableMessage.slice(opening + CURRENT_MESSAGE_OPEN_TAG.length, closing).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    throw turnMessageError(
      "envelope_unparsable",
      error instanceof Error ? error.message : String(error),
    );
  }

  return parsed;
}

type EnvelopeInput = Parameters<typeof currentTelegramMessageEnvelope>[0];

function withoutTargetNumber(input: EnvelopeInput): EnvelopeInput {
  return { ...input, replyTargetUnavailable: true, replyToSequenceId: null };
}

/** The length of an envelope, whichever mark of the target it ends up with. */
function envelopeLength(input: EnvelopeInput, inlineReply?: TelegramGroupJournalEntry): number {
  const length = currentTelegramMessageEnvelope(input, inlineReply).length;
  return input.replyToSequenceId === null ? length : Math.max(length, currentTelegramMessageEnvelope(withoutTargetNumber(input)).length);
}

/** The characters an envelope leaves for the timeline; none or fewer when the message takes the whole turn. */
function roomBeside(input: EnvelopeInput, inlineReply?: TelegramGroupJournalEntry): number {
  return TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS - TIMELINE_SEPARATOR.length - envelopeLength(input, inlineReply);
}

/**
 * The words of a target the timeline does not show. An entry of a person that did not fit has its own: Telegram knows
 * no words of a voice message, and what the journal withholds is not taken from Telegram instead.
 */
function replyTargetWords(input: PrepareTelegramGroupTurnContextInput, entry: TelegramGroupJournalEntry | undefined): TelegramReplyTargetSnapshot | null {
  return entry === undefined || entry.actorKind === "agent_self" ? input.replyTargetSnapshot ?? null : journalReplyTarget(entry);
}

/** The target's words, as many as the turn has room for: escaped, each takes one character or more. */
function withTargetWords(input: EnvelopeInput, words: TelegramReplyTargetSnapshot, kept: number, maxLength: number): EnvelopeInput {
  const whole = { ...input, replyTargetSnapshot: words };
  const excess = Math.max(0, envelopeLength(whole) - maxLength);
  return { ...input, replyTargetSnapshot: shortenedReplyTarget(words, Math.max(words.contentText.length - excess, kept)) };
}

export function createTelegramGroupTurnContextPreparer(
  dependencies: TelegramGroupTurnContextDependencies,
): TelegramGroupTurnContextPreparer {
  return async (input) => {
    // The model must always learn how a group turn was triggered, and a private chat must never
    // pretend to have a group trigger.
    if (input.groupId !== null && input.triggeredBy === undefined) {
      throw turnMessageError("trigger_missing");
    }
    if (input.groupId === null && input.triggeredBy !== undefined) {
      throw turnMessageError("trigger_unexpected");
    }
    const cursor = await dependencies.sessions.currentGroupTimelineCursor(
      input.applicationSessionId,
    );
    const useConversationTimeline = input.conversationId !== undefined;
    if (useConversationTimeline && !dependencies.timeline) {
      throw new AppError(
        "AGENT_CONVERSATION_TIMELINE_REPOSITORY_MISSING",
        "Не удалось загрузить историю личного разговора",
      );
    }
    const place = { messageThreadId: input.messageThreadId, wholeChat: input.wholeChat === true };
    const page = cursor === null
      ? {
          entries: useConversationTimeline
            ? await dependencies.timeline!.listRecent({
                beforeSequence: input.currentSequence,
                conversationId: input.conversationId!,
                limit: TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES - CURRENT_TIMELINE_ENTRY_COUNT,
                place,
              })
            : await dependencies.journal.listRecent({
            anchorEntryId: input.currentEntryId,
            beforeSequence: input.currentSequence,
            groupId: input.groupId!,
            limit: TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES - CURRENT_TIMELINE_ENTRY_COUNT,
            messageThreadId: input.messageThreadId,
          }),
          omittedBeforeSequence: null,
        }
      : useConversationTimeline
        ? await dependencies.timeline!.listIncremental({
            afterSequence: cursor,
            applicationSessionId: input.applicationSessionId,
            beforeSequence: input.currentSequence,
            conversationId: input.conversationId!,
            limit: TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES - CURRENT_TIMELINE_ENTRY_COUNT,
            place,
          })
        : await dependencies.journal.listIncremental({
            afterSequence: cursor,
            anchorEntryId: input.currentEntryId,
            applicationSessionId: input.applicationSessionId,
            beforeSequence: input.currentSequence,
            groupId: input.groupId!,
            limit: TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES - CURRENT_TIMELINE_ENTRY_COUNT,
            messageThreadId: input.messageThreadId,
          });
    const select = (entries: readonly TelegramGroupJournalEntry[], room: number, protectedSequenceId: string | null) =>
      room <= 0 ? { context: null, entries: [] } : selectTelegramGroupJournalContext(
        entries, input.timezone, room, page.omittedBeforeSequence, protectedSequenceId, TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES - CURRENT_TIMELINE_ENTRY_COUNT,
      );
    // The message itself must fit; the words of its target join it while there is room.
    let message: EnvelopeInput = { ...input, replyQuotedText: null, replyTargetSnapshot: null };
    if (envelopeLength(message) > TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS) {
      throw new AppError(
        "AGENT_TELEGRAM_TURN_CONTEXT_TOO_LARGE",
        "Текущее сообщение превышает допустимый размер контекста разговора",
      );
    }
    const quoted = { ...message, replyQuotedText: input.replyQuotedText };
    if (envelopeLength(quoted) <= TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS) message = quoted;
    let selected = select(page.entries, roomBeside(message), input.replyToSequenceId);
    let inlineReply: TelegramGroupJournalEntry | undefined;
    const replyEntry = input.groupId === null ? undefined : selected.entries.find(
      (entry) => entry.sequenceId === input.replyToSequenceId,
    );
    if (replyEntry) {
      const inlineRoom = roomBeside(message, replyEntry);
      if (inlineRoom > 0) {
        const withInlineReply = select(page.entries, inlineRoom, input.replyToSequenceId);
        // The inline copy is presentation only. Never lose an otherwise readable long reply or
        // silently shorten its text to fit it twice; the existing timeline/id contract still works.
        if (withInlineReply.entries.some((entry) => entry.sequenceId === replyEntry.sequenceId)) {
          selected = withInlineReply;
          inlineReply = replyEntry;
        }
      }
    }
    // A DB-resolved reply is usable only when its protected target survived model-context bounds.
    const targetIncluded = input.replyToSequenceId !== null &&
      selected.context?.includes(`\n#${input.replyToSequenceId} [`) === true;
    let resolvedCurrentMessageEnvelope: string;
    if (targetIncluded || (input.replyToSequenceId === null && !input.replyTargetUnavailable)) {
      resolvedCurrentMessageEnvelope = currentTelegramMessageEnvelope(message, inlineReply);
    } else {
      const missing = withoutTargetNumber(message);
      const words = replyTargetWords(input, page.entries.find((entry) => entry.sequenceId === input.replyToSequenceId));
      const kept = words === null ? undefined : [
        ...(input.replyTargetUnavailable ? [words.contentText.length] : []), REPLY_TARGET_FIRST_CHARACTERS,
      ].find((length) => roomBeside({ ...missing, replyTargetSnapshot: shortenedReplyTarget(words, length) }) > 0);
      const shown = words === null || kept === undefined ? missing : { ...missing, replyTargetSnapshot: shortenedReplyTarget(words, kept) };
      // Left among the entries, a target that does not fit would push the others out before itself.
      selected = select(page.entries.filter((entry) => entry.sequenceId !== input.replyToSequenceId), roomBeside(shown), null);
      const taken = selected.context === null ? 0 : selected.context.length + TIMELINE_SEPARATOR.length;
      resolvedCurrentMessageEnvelope = currentTelegramMessageEnvelope(
        words === null || kept === undefined ? missing : withTargetWords(missing, words, kept, TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS - taken),
      );
    }
    const durableMessage = composeTelegramTurnMessage(selected.context, resolvedCurrentMessageEnvelope);
    if (durableMessage.length > TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS) {
      throw new AppError(
        "AGENT_TELEGRAM_TURN_CONTEXT_TOO_LARGE",
        "История разговора превышает допустимый размер контекста",
      );
    }
    return {
      cursorSequence: input.currentSequence,
      durableMessage,
      currentMessageEnvelope: resolvedCurrentMessageEnvelope,
      omittedBeforeSequence: page.omittedBeforeSequence,
      visibleEntryIds: [
        ...selected.entries.flatMap((entry) => entry.entryId ? [entry.entryId] : []),
        input.currentEntryId,
      ],
      visibleTimelineEntries: selected.entries,
    };
  };
}

export const telegramGroupTurnContextPreparer = createTelegramGroupTurnContextPreparer({
  journal: telegramGroupJournalRepository,
  sessions: groupTimelineCursorRepository,
  timeline: conversationTimelineRepository,
});
