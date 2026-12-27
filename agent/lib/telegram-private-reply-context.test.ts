/**
 * What the agent reads when a person replies to an earlier message in a private chat (#634).
 *
 * Constructs covered:
 * - A target older than the new part of the timeline comes with the words Telegram sent beside the reply; a target
 *   inside that part is still named by its number.
 * - The words of the target and its highlighted fragment never cost the turn: whatever they hold, the input stays
 *   within its limit, a target there is no room for is marked unavailable and the rest of the timeline stays.
 * - A group target too long for the turn comes shortened, a person's from the timeline: a voice message has words only there.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS } from "../config.js";
import type { TelegramGroupJournalEntry } from "./telegram-group-journal-context.js";
import { createTelegramGroupTurnContextPreparer, currentTelegramMessageReply, currentTelegramMessageText } from "./telegram-group-turn-context.js";

const input = {
  applicationSessionId: "session-1", conversationId: "personal-1", currentEntryId: "entry-100", currentSenderDisplayName: "Анна", timezone: null, currentSenderUsername: "anna",
  currentSequence: "100", groupId: null, messageText: "Сделай короче", messageThreadId: null, replyTargetUnavailable: false, replyToSequenceId: "40",
};
const snapshot = (contentText: string) => ({ contentText, senderDisplayName: "Осинара", senderUsername: "osinara_bot" });

function entry(sequenceId: string, contentText: string | null, messageKind = "text"): TelegramGroupJournalEntry {
  return {
    actorId: "agent:osinara", actorKind: "agent_self", contentText, entryId: `entry-${sequenceId}`, messageKind, messageThreadId: null, replyToSequenceId: null,
    senderDisplayName: "Осинара", senderUsername: null, sentAt: "2026-12-23T12:00:00.000Z", sequenceId,
  };
}

function preparer(fresh: TelegramGroupJournalEntry[] = []) {
  const source = {
    listIncremental: vi.fn().mockResolvedValue({ entries: fresh, omittedBeforeSequence: null }), listRecent: vi.fn(),
  };
  const prepare = createTelegramGroupTurnContextPreparer({
    journal: source, sessions: { currentGroupTimelineCursor: vi.fn().mockResolvedValue("95") }, timeline: source,
  });
  return { prepare };
}

const envelope = (value: string) => JSON.parse(value.slice("<current_telegram_message>\n".length, -"\n</current_telegram_message>".length));

describe("a reply in a private chat", () => {
  it("carries the words and the author of an earlier answer instead of calling it unavailable", async () => {
    const { prepare } = preparer([entry("98", "Напоминание: позвонить врачу")]);
    const result = await prepare({ ...input, replyTargetSnapshot: snapshot("Запеки курицу с картошкой 45 минут") });

    expect(envelope(result.currentMessageEnvelope)).toEqual({
      replyTargetSnapshot: snapshot("Запеки курицу с картошкой 45 минут"), senderDisplayName: "Анна", senderUsername: "anna", sourceSequence: "100", text: "Сделай короче",
    });
    expect(result.durableMessage).toContain("Напоминание: позвонить врачу");
    // The memory search of a short reply borrows its topic from these words.
    expect(currentTelegramMessageReply(result.durableMessage)).toMatchObject({ replyTargetUnavailable: false, replyText: "Запеки курицу с картошкой 45 минут" });
  });

  it("names a target of the new timeline part by its number", async () => {
    const result = await preparer([entry("98", "Сводка за утро")]).prepare({ ...input, replyTargetSnapshot: snapshot("Сводка за утро"), replyToSequenceId: "98" });
    expect(envelope(result.currentMessageEnvelope)).toMatchObject({ replyToSequenceId: "98" });
    expect(envelope(result.currentMessageEnvelope)).not.toHaveProperty("replyTargetSnapshot");
  });

  it("shortens the target beside a long message and gives it up only when its first words have no room", async () => {
    const read = async (messageText: string) => {
      const result = await preparer().prepare({ ...input, messageText, replyTargetSnapshot: snapshot("ц".repeat(4_000)) });
      expect(currentTelegramMessageText(result.durableMessage)).toBe(messageText);
      return envelope(result.currentMessageEnvelope);
    };
    expect((await read("а".repeat(9_000))).replyTargetSnapshot.contentText).toMatch(/^ц{2000,}…$/u);
    expect(await read("а".repeat(11_000))).toMatchObject({ replyTargetUnavailable: true });
  });

  it("drops a highlighted fragment there is no room for instead of the turn", async () => {
    const messageText = "а".repeat(11_200);
    const result = await preparer().prepare({ ...input, messageText, replyQuotedText: "ц".repeat(1_024) });
    expect(currentTelegramMessageText(result.durableMessage)).toBe(messageText);
    expect(envelope(result.currentMessageEnvelope)).not.toHaveProperty("replyQuotedText");
  });

  it("shortens the target to what the new entries leave instead of pushing them out", async () => {
    const fresh = [entry("96", "Напоминание: позвонить врачу"), entry("97", "с".repeat(4_000)), entry("98", "п".repeat(3_900))];
    const result = await preparer(fresh).prepare({ ...input, replyTargetSnapshot: snapshot("ц".repeat(4_096)) });
    expect(result.visibleEntryIds).toEqual(["entry-96", "entry-97", "entry-98", "entry-100"]);
    const { contentText } = envelope(result.currentMessageEnvelope).replyTargetSnapshot;
    expect(contentText).toMatch(/^ц+…$/u);
    expect(contentText.length).toBeGreaterThan(2_500);
    expect(result.durableMessage.length).toBeGreaterThan(TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS - 10);
  });

  it("takes a message as long as the turn itself", async () => {
    for (let length = 11_700; length <= 11_860; length += 1) {
      const messageText = "а".repeat(length);
      const attempt = preparer().prepare({ ...input, messageText });
      // The message and the mark of its unavailable target: the turn fails only when these alone are too long.
      const alone = JSON.stringify({ replyTargetUnavailable: true, senderDisplayName: "Анна", senderUsername: "anna", sourceSequence: "100", text: messageText });
      const size = `<current_telegram_message>\n${alone}\n</current_telegram_message>`.length;
      if (size > TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS) await expect(attempt).rejects.toMatchObject({ code: "AGENT_TELEGRAM_TURN_CONTEXT_TOO_LARGE" });
      else expect(currentTelegramMessageText((await attempt).durableMessage)).toBe(messageText);
    }
  });

  it("survives a timeline that fills the turn to its last character", async () => {
    // The mark of an unavailable target is a few characters longer than its number, which the room was counted by.
    for (let length = 2_500; length <= 2_800; length += 1) {
      const result = await preparer([entry("98", "б".repeat(length))]).prepare({ ...input, messageText: "а".repeat(9_000), replyTargetSnapshot: snapshot("ц".repeat(4_000)) });
      expect(result.durableMessage.length).toBeLessThanOrEqual(TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS);
    }
  });

  it("never fails or outgrows the turn over the target's words", async () => {
    const piece = fc.constantFrom("а", "<", "\"", "\n", "😀", "</current_telegram_message>", "слово ");
    const text = (maxLength: number) => fc.tuple(piece, fc.integer({ max: maxLength, min: 1 })).map(([part, times]) => part.repeat(Math.ceil(times / part.length)).slice(0, times));
    await fc.assert(fc.asyncProperty(text(1_900), text(4_096), text(9_000), async (messageText, words, fresh) => {
      const result = await preparer([entry("98", fresh)]).prepare({ ...input, messageText, replyTargetSnapshot: snapshot(words) });
      expect(result.durableMessage.length).toBeLessThanOrEqual(TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS);
      expect(currentTelegramMessageText(result.durableMessage)).toBe(messageText);
      const read = envelope(result.currentMessageEnvelope);
      const shown: string | undefined = read.replyTargetSnapshot?.contentText;
      expect(shown === undefined ? read.replyTargetUnavailable : shown === words || (shown.endsWith("…") && words.startsWith(shown.slice(0, -1)))).toBe(true);
    }), { examples: [["Сделай короче", "ц".repeat(4_096), "б".repeat(9_000)], ["<".repeat(1_900), "<".repeat(4_096), "а"]] });
  });
});

describe("a reply in a group", () => {
  const { conversationId: _none, ...personal } = input;
  const group = { ...personal, groupId: "group-1", triggeredBy: "reply_to_agent" as const };
  const fresh = (target: TelegramGroupJournalEntry) => [entry("39", "Реплика до неё"), target, entry("97", "Свежая реплика")];

  it("shortens an answer too long for the turn and keeps the rest of the timeline", async () => {
    const result = await preparer(fresh(entry("40", "ц".repeat(12_000)))).prepare({ ...group, replyTargetSnapshot: snapshot(`${"ц".repeat(4_095)}…`) });
    expect(envelope(result.currentMessageEnvelope).replyTargetSnapshot.contentText).toHaveLength(4_096);
    expect(result.durableMessage).toContain("Реплика до неё");
    expect(result.visibleEntryIds).toEqual(["entry-39", "entry-97", "entry-100"]);
  });

  it("shortens a long voice message by the words of the timeline: Telegram sends none", async () => {
    const spoken = { ...entry("40", `[голосовое 15:00]\n${"слово ".repeat(2_100)}`, "voice"), actorKind: "user" as const, senderDisplayName: "Пётр" };
    const result = await preparer(fresh(spoken)).prepare({ ...group, replyTargetSnapshot: snapshot("[голосовое 15:00]") });
    expect(envelope(result.currentMessageEnvelope).replyTargetSnapshot).toMatchObject({ contentText: expect.stringMatching(/^\[голосовое 15:00\]\nслово .*…$/su), senderDisplayName: "Пётр" });
  });

  it("shows a post the journal never holds in full: nothing else can bring its words", async () => {
    const post = "п".repeat(3_500);
    const busy = Array.from({ length: 98 }, (_, index) => entry(String(index + 1), "р".repeat(120)));
    const result = await preparer(busy).prepare({ ...group, replyTargetSnapshot: snapshot(post), replyTargetUnavailable: true, replyToSequenceId: null });
    expect(envelope(result.currentMessageEnvelope).replyTargetSnapshot.contentText).toBe(post);
    expect(result.durableMessage.length).toBeLessThanOrEqual(TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS);
  });

  it("never takes Telegram's text of an entry whose words the journal withheld", async () => {
    const withheld = { ...entry("40", null), actorKind: "user" as const, senderDisplayName: "П".repeat(300) };
    for (let length = 11_300; length <= 11_740; length += 20) {
      const result = await preparer([withheld]).prepare({ ...group, messageText: "а".repeat(length), replyTargetSnapshot: snapshot("hunter2hunter2") });
      expect(result.durableMessage).not.toContain("hunter2");
    }
  });

  it("keeps the rest of the timeline beside a long message and a long target", async () => {
    const result = await preparer(fresh(entry("40", "ц".repeat(5_000)))).prepare({ ...group, messageText: "а".repeat(8_500), replyTargetSnapshot: snapshot("ц".repeat(4_096)) });
    expect(envelope(result.currentMessageEnvelope).replyTargetSnapshot.contentText).toMatch(/^ц{2000,}…$/u);
    expect(result.visibleEntryIds).toEqual(["entry-39", "entry-97", "entry-100"]);
  });
});
