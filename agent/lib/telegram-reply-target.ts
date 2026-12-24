/**
 * Whose words a turn shows for the message it answers (#634).
 *
 * Exports:
 * - `replyTargetForTurn`: the reply target and the highlighted fragment as this turn may show them.
 *
 * Key constructs:
 * - The bot's message is shown as Telegram sent it beside the reply: a long answer goes out as several messages, and
 *   the person answers one of them, while the journal holds the whole.
 * - A person's own message in a private chat is shown from the journal. Telegram would send whatever stands in the
 *   chat: a bare duration for a voice message, and the key itself for an API key the bot could not delete, although
 *   the owner was told the agent has not seen it. The journal has the transcript and the notice in place of the key,
 *   and what it withholds stays withheld, the highlighted fragment included.
 * - A burst or an album has one journal entry under the number of its first message, so a later one is unknown there.
 *   Such a message is shown from Telegram unless it looks like a key or another secret: a key that came outside its
 *   wait never reached the journal either. The price is a long name with digits taken for a key now and then.
 * - In a group the timeline brings the target itself (`telegram-group-turn-context.ts`); Telegram's text is only for a
 *   target it does not hold, by the rule the journal stores messages by, whoever wrote it but this bot.
 */
import type { TelegramMessage } from "../runtime/telegram/inbound.js";
import { classifyApiKeyMessage } from "./api-keys/api-key-message.js";
import type { conversationTimelineRepository } from "./conversation-timeline-repository.js";
import { memoryContentRejectionCode } from "./memory-content-policy.js";
import { withoutApiKeyDeliveredModelText } from "./telegram-model-placeholders.js";
import { isReplyToBot } from "./telegram-message-policy.js";
import { journalReplyTarget, replyTargetFullText, telegramReplyTargetProjection, type TelegramReplyTargetProjection } from "./telegram-reply-target-snapshot.js";

const WITHHELD: TelegramReplyTargetProjection = { quotedText: null, snapshot: null };

function holdsKeyNotice(text: string): boolean {
  return withoutApiKeyDeliveredModelText(text) !== text;
}

export async function replyTargetForTurn(
  input: {
    readonly botUsername: string;
    /** The private conversation; null in a group. */
    readonly conversationId: string | null;
    readonly message: TelegramMessage;
    readonly replyToSequenceId: string | null;
  },
  journal: Pick<typeof conversationTimelineRepository, "findEntry">,
): Promise<TelegramReplyTargetProjection> {
  const { botUsername, conversationId, message, replyToSequenceId } = input;
  const target = telegramReplyTargetProjection(message);
  if (target.snapshot === null && target.quotedText === null && conversationId === null) return target;
  // A private chat holds no bot but this one.
  if (message.replyToMessage === undefined || isReplyToBot(message, botUsername) ||
    (conversationId !== null && message.replyToMessage.from?.isBot === true)) return target;
  const words = [replyTargetFullText(message), target.quotedText].filter((text) => typeof text === "string");
  const storable = words.every((text) => memoryContentRejectionCode(text) === null);
  if (conversationId === null) return storable ? target : WITHHELD;
  const entry = replyToSequenceId === null ? null : await journal.findEntry({ conversationId, sequenceId: replyToSequenceId });
  if (entry === null) return storable && words.every((text) => classifyApiKeyMessage(text).kind === "ordinary") ? target : WITHHELD;
  if (entry.actorKind === "agent_self") return target;
  const snapshot = journalReplyTarget(entry);
  return { quotedText: snapshot === null || holdsKeyNotice(snapshot.contentText) ? null : target.quotedText, snapshot };
}
