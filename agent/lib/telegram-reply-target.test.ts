/**
 * Whose words a turn shows for the message it answers (#634).
 *
 * Constructs covered:
 * - A person's own message in a private chat is quoted from the journal alone: there a voice message has its words, forwarded and captioned ones
 *   included, and an API key the bot could not delete from the chat has only the application's notice. What the journal withholds stays withheld,
 *   the highlighted fragment included.
 * - A message the journal does not know by its number (a later one of a burst or an album) is quoted from Telegram unless it looks like a secret.
 * - The bot's message is quoted as Telegram sent it, so a reply to one part of a long answer shows that part.
 * - A message without an author is told apart by the journal.
 * - A group reads nothing here: its timeline brings the target itself, and a text the journal would not store is not shown.
 */
import { describe, expect, it, vi } from "vitest";

import type { TelegramMessage } from "../runtime/telegram/inbound.js";
import type { TelegramGroupJournalEntry } from "./telegram-group-journal-context.js";
import { apiKeyDeliveredModelText } from "./telegram-model-placeholders.js";
import { replyTargetForTurn } from "./telegram-reply-target.js";

const KEY = "sk-proj-AbCdEf0123456789AbCdEf0123456789";

function reply(target: Record<string, unknown>, options: { bot?: boolean; nobody?: boolean; quote?: string } = {}): TelegramMessage {
  const chat = { id: "101", type: "private" as const };
  const isBot = options.bot === true;
  const from = { first_name: isBot ? "Осинара" : "Анна", id: isBot ? 900 : 101, is_bot: isBot };
  return {
    attachments: [], caption: "", chat, from: { firstName: "Анна", id: "101", isBot: false }, messageId: "12",
    raw: {
      reply_to_message: { chat: { id: 101, type: "private" }, ...(options.nobody === true ? {} : { from }), message_id: 10, ...target },
      ...(options.quote === undefined ? {} : { quote: { position: 0, text: options.quote } }),
    },
    replyToMessage: { chat, ...(options.nobody === true ? {} : { from: { firstName: from.first_name, id: String(from.id), isBot } }), messageId: "10" }, text: "Почему?",
  };
}

function journal(contentText: string | null | undefined, actorKind: "agent_self" | "user" = "user") {
  const entry = {
    actorId: "telegram:101", actorKind, contentText: contentText ?? null, messageKind: "text", messageThreadId: null, replyToSequenceId: null,
    senderDisplayName: "Анна", senderUsername: "anna", sentAt: "2026-12-23T12:00:00.000Z", sequenceId: "40",
  } satisfies TelegramGroupJournalEntry;
  return { findEntry: vi.fn().mockResolvedValue(contentText === undefined ? null : entry) };
}

const read = (message: TelegramMessage, source: ReturnType<typeof journal>, conversationId: string | null = "personal-1", replyToSequenceId: string | null = "40") =>
  replyTargetForTurn({ botUsername: "osinara_bot", conversationId, message, replyToSequenceId }, source);

describe("replyTargetForTurn", () => {
  it.each([
    ["a voice message", { voice: { duration: 10, file_id: "v" } }, "[голосовое 0:10]\nкупи молоко"],
    ["a forwarded voice message", { forward_origin: { date: 1, sender_user_name: "Пётр", type: "hidden_user" }, voice: { duration: 10, file_id: "v" } }, "↪ Переслано от Пётр\n> [голосовое 0:10]\n> купи молоко"],
    ["a voice message with a caption", { caption: "вот", voice: { duration: 10, file_id: "v" } }, "[голосовое 0:10]\nвот\nкупи молоко"],
  ])("quotes %s with the words the journal holds", async (_name, target, stored) => {
    await expect(read(reply(target), journal(stored))).resolves.toEqual({
      quotedText: null, snapshot: { contentText: stored, senderDisplayName: "Анна", senderUsername: "anna" },
    });
  });

  it("keeps an API key left in the chat from the model", async () => {
    const notice = apiKeyDeliveredModelText({ applied: true, name: "hub", variables: { apiKey: "HUB_API_KEY", baseUrl: "HUB_BASE_URL" } });
    // The owner's next words may have joined the key's message in one burst, and with it its journal entry.
    for (const [stored, sequence] of [[notice, "40"], [`${notice}\n\nдержи`, "40"], [null, "40"], [undefined, null]] as const) {
      const target = await read(reply({ text: KEY }, { quote: KEY.slice(0, 20) }), journal(stored), "personal-1", sequence);
      expect(JSON.stringify(target)).not.toContain("sk-proj");
      expect(target.quotedText).toBeNull();
      expect(target.snapshot?.contentText ?? null).toBe(stored ?? null);
    }
  });

  it("keeps the highlighted fragment of an ordinary message of the person", async () => {
    await expect(read(reply({ text: "купи молоко и хлеб" }, { quote: "хлеб" }), journal("купи молоко и хлеб"))).resolves.toMatchObject({
      quotedText: "хлеб", snapshot: { contentText: "купи молоко и хлеб" },
    });
  });

  it("quotes a later message of a burst, which the journal does not know, as Telegram sent it", async () => {
    await expect(read(reply({ text: "адрес: Лесная 5" }, { quote: "Лесная 5" }), journal(undefined), "personal-1", null)).resolves.toMatchObject({
      quotedText: "Лесная 5", snapshot: { contentText: "адрес: Лесная 5", senderDisplayName: "Анна" },
    });
  });

  it.each(["пароль: hunter2hunter2", `вот он ${KEY}`])("withholds an unknown message that looks like a secret: %s", async (text) => {
    await expect(read(reply({ text }, { quote: text }), journal(undefined), "personal-1", null)).resolves.toEqual({ quotedText: null, snapshot: null });
  });

  it("tells the bot's message without an author by the journal", async () => {
    await expect(read(reply({ text: "Вторая часть" }, { nobody: true }), journal("Первая часть\n\nВторая часть", "agent_self")))
      .resolves.toMatchObject({ snapshot: { contentText: "Вторая часть" } });
  });

  it("quotes the very message of the bot, not the whole answer the journal holds", async () => {
    const source = journal("Первая часть\n\nВторая часть");
    await expect(read(reply({ text: "Вторая часть" }, { bot: true }), source)).resolves.toMatchObject({ snapshot: { contentText: "Вторая часть", senderDisplayName: "Осинара" } });
    expect(source.findEntry).not.toHaveBeenCalled();
  });

  it.each([["another bot", "crm_bot"], ["an anonymous administrator", "GroupAnonymousBot"]])("withholds a secret of %s in a group, but not the bot's own words", async (_name, username) => {
    const from = (name: string) => {
      const message = reply({ text: "пароль: hunter2hunter2" }, { bot: true, quote: "hunter2hunter2" });
      return { ...message, replyToMessage: { ...message.replyToMessage!, from: { id: "900", isBot: true, username: name } } };
    };
    await expect(read(from(username), journal(undefined), null)).resolves.toEqual({ quotedText: null, snapshot: null });
    await expect(read(from("Osinara_Bot"), journal(undefined), null)).resolves.toMatchObject({ quotedText: "hunter2hunter2" });
  });

  it("looks for a secret in the whole message, not in the part a turn shows", async () => {
    const text = `${"слово ".repeat(690)}пароль: hunter2hunter2`;
    await expect(read(reply({ text }, { quote: "hunter2hunter2" }), journal(undefined), null)).resolves.toEqual({ quotedText: null, snapshot: null });
  });

  it("does not read a private journal for a group", async () => {
    const source = journal("из журнала");
    await expect(read(reply({ text: "из Telegram" }), source, null)).resolves.toMatchObject({ snapshot: { contentText: "из Telegram" } });
    await expect(read(reply({ text: "пароль: hunter2hunter2" }, { quote: "hunter2hunter2" }), source, null)).resolves.toEqual({ quotedText: null, snapshot: null });
    expect(source.findEntry).not.toHaveBeenCalled();
  });
});
