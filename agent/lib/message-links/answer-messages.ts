/**
 * The messages of the group an answer points at: links in its text and the message it goes under.
 *
 * Exports:
 * - `withGroupMessageLinks`: the text to send, record numbers turned into addresses (#640).
 * - `answerReplyTarget`: the message the model chose to answer, or null for the ordinary place (#652).
 * - `answerMessagesNotice`: what is wrong with the numbers of an answer, told to the model once
 *   before anything is sent.
 *
 * Key constructs:
 * - The number is the model's, the group is the turn's own: whatever is not a message of this group
 *   is never linked or answered.
 * - After its one correction an answer goes out in any case: a lost link leaves its words, a lost
 *   place leaves the ordinary reply, and the log names the numbers.
 * - Telegram refuses a reply to a message of another forum topic, so such a message is no place.
 */
import { readTelegramStandaloneDirective } from "../telegram-standalone-directive.js";
import { groupMessageRepository } from "./group-message-repository.js";
import { messageReferenceNumbers, telegramMessageAddress, withMessageAddresses } from "./message-reference.js";

type GroupMessages = Pick<typeof groupMessageRepository, "find">;

type SessionAttributes = Readonly<Record<string, unknown>> | undefined;

const GROUP_CHAT_TYPES = new Set<unknown>(["group", "supergroup"]);

/** Where the turn's answer goes: its verified group and forum topic; null outside a group. */
function answerPlace(attributes: SessionAttributes): { readonly groupId: string; readonly topic: string | null } | null {
  const { groupId, telegramChatType, telegramForumTopicId } = attributes ?? {};
  if (typeof groupId !== "string" || !GROUP_CHAT_TYPES.has(telegramChatType)) return null;
  return { groupId, topic: typeof telegramForumTopicId === "string" ? telegramForumTopicId : null };
}

export async function withGroupMessageLinks(
  input: { readonly groupId: string | null; readonly markdown: string; readonly telegramChatId: string; readonly turnId: string },
  messages: GroupMessages = groupMessageRepository,
): Promise<string> {
  const numbers = messageReferenceNumbers(input.markdown);
  if (numbers.length === 0) return input.markdown;
  const found = input.groupId === null ? new Map() : await messages.find(input.groupId, numbers);
  const addresses = new Map<string, string>();
  for (const number of numbers) {
    const messageId = found.get(number)?.telegramMessageIds[0];
    const address = messageId === undefined ? null : telegramMessageAddress(input.telegramChatId, messageId);
    if (address !== null) addresses.set(number, address);
  }
  const unknown = numbers.filter((number) => !found.has(number));
  if (unknown.length > 0) {
    console.warn(JSON.stringify({ code: "AGENT_MESSAGE_LINK_DROPPED", numbers: unknown, turnId: input.turnId }));
  }
  return withMessageAddresses(input.markdown, addresses);
}

export async function answerReplyTarget(
  input: { readonly attributes: SessionAttributes; readonly number: string; readonly turnId: string },
  messages: GroupMessages = groupMessageRepository,
): Promise<{ readonly entryId: string; readonly telegramMessageId: string } | null> {
  const place = answerPlace(input.attributes);
  const target = place === null ? undefined : (await messages.find(place.groupId, [input.number])).get(input.number);
  const telegramMessageId = target?.telegramMessageIds[0];
  if (target === undefined || telegramMessageId === undefined || target.messageThreadId !== place?.topic) {
    console.warn(JSON.stringify({
      code: "AGENT_TELEGRAM_REPLY_TARGET_IGNORED",
      number: input.number,
      reason: target === undefined ? "unknown" : "other_topic",
      turnId: input.turnId,
    }));
    return null;
  }
  return { entryId: target.entryId, telegramMessageId };
}

export async function answerMessagesNotice(
  input: { readonly attributes: SessionAttributes; readonly text: string },
  messages: GroupMessages = groupMessageRepository,
): Promise<string | undefined> {
  const place = answerPlace(input.attributes);
  if (place === null) return undefined;
  const { markdown, replyTo } = readTelegramStandaloneDirective(input.text);
  const numbers = [...new Set([...(replyTo === undefined ? [] : [replyTo]), ...messageReferenceNumbers(markdown)])];
  if (numbers.length === 0) return undefined;
  const found = await messages.find(place.groupId, numbers);
  const unknown = numbers.filter((number) => !found.has(number));
  const target = replyTo === undefined ? undefined : found.get(replyTo);
  const problems = [
    unknown.length === 0
      ? null
      : `it points at messages this group does not hold: ${unknown.map((number) => `#${number}`).join(", ")}. The number after \`#\` is the one in the timeline, in \`list_group_history\` or in \`sourceMessage\` of a memory record; \`message_id\` and the names of attachment folders are other numbers`,
    target === undefined || target.messageThreadId === place.topic
      ? null
      : `message #${replyTo} is in another topic of this group, and an answer cannot be placed under it: link to it instead`,
  ].filter((problem) => problem !== null);
  if (problems.length === 0) return undefined;
  return `Your answer was not delivered: ${problems.join("; ")}. Write the whole answer again with the right numbers, or without the link or the \`[[reply:...]]\` line. Do not mention this notice.`;
}
