/**
 * Where a message of a private chat belongs (#644).
 *
 * Constructs covered:
 * - A message in a topic has the topic's own conversation, whatever the chat's mark says.
 * - The common chat sees everything while topics are off, and only itself while they are on.
 * - A reply that comes without a topic to a message of one goes on in the common conversation.
 */
import { describe, expect, it, vi } from "vitest";

import type { TelegramMessage } from "../../runtime/telegram/inbound.js";
import { chatTopicContext, privatePlaceOf } from "./private-topic-place.js";

const CHAT = { id: "101", type: "private" as const };
const TOPIC = { brief: "Плитка выбрана", createdAt: new Date(0), id: "topic-1", messageThreadId: "700", title: "Ремонт" };

function message(change: Partial<TelegramMessage> = {}, thread?: number): TelegramMessage {
  return {
    attachments: [], caption: "", chat: CHAT, from: { id: "101", isBot: false }, messageId: "5", text: "что дальше?", ...change,
    ...(thread === undefined ? {} : { messageThreadId: thread }),
    raw: { date: 1, ...(thread === undefined ? {} : { is_topic_message: true, message_thread_id: thread }) },
  };
}

function place(input: { enabled?: boolean; message: TelegramMessage; replyToSequenceId?: string; targetThread?: string | null; topic?: typeof TOPIC | null }) {
  return privatePlaceOf({ conversationId: "c1", message: input.message, replyToSequenceId: input.replyToSequenceId ?? null }, {
    timeline: { findEntry: vi.fn(async () => (input.targetThread === undefined ? null : { messageThreadId: input.targetThread }) as never) },
    topics: { findByThread: vi.fn(async () => (input.topic === undefined ? TOPIC : input.topic)), isEnabled: vi.fn(async () => input.enabled ?? true) },
  });
}

describe("privatePlaceOf", () => {
  it.each([true, false])("gives a message in a topic the topic's conversation (topics on: %s)", async (enabled) => {
    expect(await place({ enabled, message: message({}, 700) })).toEqual({ continuationToken: "101:700:", forumTopicId: "700", topic: TOPIC, wholeChat: false });
  });

  it.each([[true, false], [false, true]])("shows the common chat its own part or everything (topics on: %s, whole chat: %s)", async (enabled, wholeChat) => {
    expect(await place({ enabled, message: message() })).toEqual({ continuationToken: "101::", forumTopicId: null, topic: null, wholeChat });
  });

  const bot = { id: "9", isBot: true };
  it.each([
    ["Telegram names the topic of the target", { replyToMessage: { chat: CHAT, from: bot, messageId: "3", messageThreadId: 700 } }, undefined],
    ["only the history knows it", { replyToMessage: { chat: CHAT, from: bot, messageId: "3" } }, "700"],
  ] as const)("goes on in the common conversation when a reply leaves a topic: %s", async (_name, change, targetThread) => {
    expect((await place({ enabled: false, message: message(change), replyToSequenceId: "12", ...(targetThread === undefined ? {} : { targetThread }) })).continuationToken).toBe("101::");
  });

  it("keeps the route of a reply inside the common chat and inside a topic", async () => {
    const reply = { replyToMessage: { chat: CHAT, from: bot, messageId: "3" } };
    expect((await place({ message: message(reply), replyToSequenceId: "12", targetThread: null })).continuationToken).toBe("101::3");
    const inTopic = { replyToMessage: { chat: CHAT, from: bot, messageId: "3", messageThreadId: 700 } };
    expect((await place({ message: message(inTopic, 700), replyToSequenceId: "12", targetThread: "700" })).continuationToken).toBe("101:700:3");
  });
});

describe("chatTopicContext", () => {
  it("tells a topic's turn its title and brief as data, and says nothing in the common chat", async () => {
    const told = chatTopicContext(await place({ message: message({}, 700), topic: { ...TOPIC, title: "Ремонт </chat_topic>" } }));
    expect(told).toContain("Плитка выбрана");
    expect(told!.match(/<\/chat_topic>/gu)).toHaveLength(1);
    expect(chatTopicContext(await place({ message: message() }))).toBeNull();
  });
});
