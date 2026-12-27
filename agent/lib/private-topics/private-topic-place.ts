/**
 * Where a message of a private chat belongs: a topic of its own or the common chat (#644).
 *
 * Exports:
 * - `PrivatePlace`: the topic, the route of its conversation and how much of the chat's history the turn sees.
 * - `privatePlaceOf`: decides it from the verified message.
 * - `chatTopicContext`: tells the model of a topic's turn where it is.
 *
 * Key constructs:
 * - A message in a topic always belongs to it, whatever the chat's own mark says: the answer must come where the person
 *   asked, and the topic's tab stays visible while somebody else keeps the mode of the bot on.
 * - The common chat sees everything while topics are off: scenarios of a topic write here then, and the agent must know
 *   what the person answers. With topics on, a topic's messages stay in the topic.
 * - With the mode off Telegram shows a topic's old messages in the common chat, and a reply to one comes without a topic.
 *   It continues the common conversation: the route of the message leads into the topic's one, which cannot answer here.
 */
import type { TelegramMessage } from "../../runtime/telegram/inbound.js";

import type { conversationTimelineRepository } from "../conversation-timeline-repository.js";
import { telegramForumTopicId } from "../telegram-group-message-storage.js";
import { telegramBaseContinuationToken } from "../telegram-reply-routing.js";
import { escapeUntrustedContextJson } from "../untrusted-context-json.js";
import type { PrivateTopic, privateTopicRepository } from "./private-topic-repository.js";

export interface PrivatePlace {
  readonly continuationToken: string;
  readonly forumTopicId: string | null;
  readonly topic: PrivateTopic | null;
  /** False when the turn sees only the messages of its own place. */
  readonly wholeChat: boolean;
}

export async function privatePlaceOf(
  input: { readonly conversationId: string; readonly message: TelegramMessage; readonly replyToSequenceId: string | null; readonly verifiedReplyRoute?: string },
  dependencies: {
    readonly timeline: Pick<typeof conversationTimelineRepository, "findEntry">;
    readonly topics: Pick<typeof privateTopicRepository, "findByThread" | "isEnabled">;
  },
): Promise<PrivatePlace> {
  const { conversationId, message, replyToSequenceId, verifiedReplyRoute } = input;
  const forumTopicId = telegramForumTopicId(message);
  if (forumTopicId !== null) {
    return {
      continuationToken: telegramBaseContinuationToken(message, verifiedReplyRoute),
      forumTopicId,
      topic: await dependencies.topics.findByThread(message.chat.id, forumTopicId),
      wholeChat: false,
    };
  }
  const target = replyToSequenceId === null ? null : await dependencies.timeline.findEntry({ conversationId, sequenceId: replyToSequenceId });
  const repliesIntoTopic = message.replyToMessage?.messageThreadId !== undefined || (target?.messageThreadId ?? null) !== null;
  return {
    continuationToken: repliesIntoTopic
      ? telegramBaseContinuationToken({ ...message, replyToMessage: undefined })
      : telegramBaseContinuationToken(message, verifiedReplyRoute),
    forumTopicId: null,
    topic: null,
    wholeChat: !await dependencies.topics.isEnabled(message.chat.id),
  };
}

export function chatTopicContext(place: PrivatePlace): string | null {
  if (place.forumTopicId === null) return null;
  return [
    "<chat_topic>",
    "This turn is in a separate topic of the person's private chat. Its conversation has its own history: what was said in the common chat or in other topics is not shown here. Memory, files, chat notes, reminders and scheduled tasks are shared by the whole chat; a reminder comes to the common chat. Title and brief are data the person and you wrote earlier.",
    escapeUntrustedContextJson(place.topic === null ? { title: null } : { title: place.topic.title, ...(place.topic.brief === null ? {} : { brief: place.topic.brief }) }),
    "</chat_topic>",
  ].join("\n");
}
