/**
 * What an answer in a group does with the messages it names.
 *
 * Constructs covered:
 * - `withGroupMessageLinks`: numbers become addresses of this group's messages; a number the journal
 *   does not hold and a group without addresses leave the words.
 * - `answerReplyTarget`: a named message is a place for the answer only in the answer's own topic.
 * - `answerMessagesNotice`: the model hears about a wrong number once, before anything is sent.
 */
import { describe, expect, it, vi } from "vitest";

import { answerMessagesNotice, answerReplyTarget, withGroupMessageLinks } from "./answer-messages.js";
import type { GroupMessage } from "./group-message-repository.js";

function stored(overrides: Partial<GroupMessage> = {}): GroupMessage {
  return {
    actorKind: "user",
    contentText: "короче при mfg 3 можно будет без таких артефактов",
    entryId: "entry-video",
    messageThreadId: null,
    senderDisplayName: "Филипп",
    senderUsername: "filnickname",
    sentAt: "2026-12-24T18:29:34.000Z",
    telegramMessageIds: ["7877"],
    ...overrides,
  };
}

function journal(messages: Record<string, GroupMessage>) {
  return { find: vi.fn(async (_groupId: string, numbers: readonly string[]) =>
    new Map(numbers.flatMap((number) => messages[number] === undefined ? [] : [[number, messages[number]!] as const]))) };
}

const GROUP = { groupId: "group-1", telegramChatId: "-1003141219398", turnId: "turn-1" };

describe("withGroupMessageLinks", () => {
  it("links the words to the message of this group", async () => {
    const messages = journal({ 4415: stored() });

    expect(await withGroupMessageLinks({ ...GROUP, markdown: "[вот он](#4415), 0:39" }, messages))
      .toBe("[вот он](https://t.me/c/3141219398/7877), 0:39");
    expect(messages.find).toHaveBeenCalledWith("group-1", ["4415"]);
  });

  it("leads to the first message of a long answer sent in parts", async () => {
    const messages = journal({ 4966: stored({ actorKind: "agent_self", telegramMessageIds: ["8430", "8431"] }) });

    expect(await withGroupMessageLinks({ ...GROUP, markdown: "[мой ответ](#4966)" }, messages))
      .toBe("[мой ответ](https://t.me/c/3141219398/8430)");
  });

  it("leaves the words of a number the group does not hold and says so in the log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(await withGroupMessageLinks({ ...GROUP, markdown: "[вот он](#8405)" }, journal({}))).toBe("вот он");
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({ code: "AGENT_MESSAGE_LINK_DROPPED", numbers: ["8405"] });
    warn.mockRestore();
  });

  it("leaves the words in an ordinary group, which has no message addresses", async () => {
    expect(await withGroupMessageLinks({ ...GROUP, markdown: "[вот он](#12)", telegramChatId: "-5306107028" }, journal({ 12: stored() })))
      .toBe("вот он");
  });

  it("does not ask the database about an answer without references or outside a group", async () => {
    const messages = journal({});

    expect(await withGroupMessageLinks({ ...GROUP, markdown: "просто ответ" }, messages)).toBe("просто ответ");
    expect(await withGroupMessageLinks({ ...GROUP, groupId: null, markdown: "[вот он](#12)" }, messages)).toBe("вот он");
    expect(messages.find).not.toHaveBeenCalled();
  });
});

describe("answerReplyTarget", () => {
  const attributes = { groupId: "group-1", telegramChatType: "supergroup" };
  const input = { attributes, number: "4415", turnId: "turn-1" };

  it("finds the message to answer", async () => {
    expect(await answerReplyTarget(input, journal({ 4415: stored() }))).toEqual({ entryId: "entry-video", telegramMessageId: "7877" });
  });

  it.each([
    ["a number the group does not hold", {}, null],
    ["a message of another topic", { 4415: stored({ messageThreadId: "7" }) }, null],
  ])("has no place under %s", async (_name, messages, expected) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await answerReplyTarget(input, journal(messages as never))).toBe(expected);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({ code: "AGENT_TELEGRAM_REPLY_TARGET_IGNORED" });
    warn.mockRestore();
  });

  it("answers inside the topic both messages share", async () => {
    expect(await answerReplyTarget({ ...input, attributes: { ...attributes, telegramForumTopicId: "7" } }, journal({ 4415: stored({ messageThreadId: "7" }) })))
      .toMatchObject({ telegramMessageId: "7877" });
  });
});

describe("answerMessagesNotice", () => {
  const attributes = { groupId: "group-1", telegramChatId: "-1003141219398", telegramChatType: "supergroup" };

  it("stays quiet about an answer whose messages all exist", async () => {
    expect(await answerMessagesNotice({ attributes, text: "[[reply:#4415]]\n[вот он](#4415)" }, journal({ 4415: stored() })))
      .toBeUndefined();
  });

  it("names the numbers the group does not hold", async () => {
    const notice = await answerMessagesNotice({ attributes, text: "[[reply:#8405]]\n[вот он](#9001) и [спор](#4415)" }, journal({ 4415: stored() }));

    expect(notice).toContain("#9001");
    expect(notice).toContain("#8405");
    expect(notice).not.toContain("#4415");
    expect(notice).toContain("was not delivered");
  });

  it("explains that an answer cannot go into another topic", async () => {
    const notice = await answerMessagesNotice(
      { attributes: { ...attributes, telegramForumTopicId: "3" }, text: "[[reply:#4415]]\nда" },
      journal({ 4415: stored({ messageThreadId: "7" }) }),
    );

    expect(notice).toContain("another topic");
  });

  it("does not check a private chat", async () => {
    const messages = journal({});
    expect(await answerMessagesNotice({ attributes: { telegramChatType: "private" }, text: "[[reply:#1]]\n[a](#2)" }, messages)).toBeUndefined();
    expect(messages.find).not.toHaveBeenCalled();
  });
});
