/**
 * The tool that forwards messages of the group back into it (#652).
 *
 * Constructs covered:
 * - The model names records; Telegram gets the ids of this group's messages, in rising order, an
 *   answer in parts with all of them, and the topic of the turn.
 * - What was forwarded enters the history with its author, date and record number.
 * - An unknown number stops the call before anything is sent; nothing forwarded is a refusal, a part
 *   left out is told, and an unconfirmed send is never repeated.
 */
import type { ToolContext } from "../../runtime/tool.js";
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../app-error.js";
import type { GroupMessage } from "../message-links/group-message-repository.js";
import { createForwardMessageTool } from "../tools/forward_message.js";

const GROUP = {
  groupId: "group-1", groupType: "external", telegramChatId: "-1001", telegramChatType: "supergroup",
  telegramForumTopicId: "7", telegramMessageThreadId: "7", telegramReplyToMessageId: "41",
};

const VIDEO: GroupMessage = {
  actorKind: "user", contentText: "[видео 0:39]\nкороче при mfg 3", entryId: "entry-video", messageThreadId: null,
  senderDisplayName: "Филипп", senderUsername: "filnickname", sentAt: "2026-12-24T21:29:34.000Z", telegramMessageIds: ["7877"],
};
const ANSWER: GroupMessage = {
  ...VIDEO, actorKind: "agent_self", contentText: "мой длинный ответ", entryId: "entry-answer", senderDisplayName: "Осинара",
  senderUsername: null, telegramMessageIds: ["7001", "7002"],
};

function context(attributes: Record<string, string>): ToolContext {
  return {
    callId: "call-forward-1",
    session: {
      auth: {
        current: {
          attributes: { familyId: "family-1", role: "owner", ...attributes }, authenticator: "telegram",
          principalId: "user-1", principalType: "user",
        },
        initiator: null,
      },
      id: "wrun-forward",
      turn: { id: "turn-forward", sequence: 1 },
    },
  } as unknown as ToolContext;
}

function dependencies(found: Record<string, GroupMessage>, forward = vi.fn().mockResolvedValue({ telegramMessageIds: ["9001"] })) {
  return {
    findMessages: vi.fn(async (_groupId: string, numbers: readonly string[]) =>
      new Map(numbers.flatMap((number) => found[number] === undefined ? [] : [[number, found[number]!] as const]))),
    forward,
    recordTimeline: vi.fn().mockResolvedValue(true),
  };
}

const execute = async (deps: ReturnType<typeof dependencies>, input: unknown, attributes: Record<string, string> = GROUP) =>
  await createForwardMessageTool(deps as never).execute(input as never, context(attributes)) as Record<string, unknown>;

describe("forward_message", () => {
  it("forwards the original into the same chat and topic and records whose words they are", async () => {
    const deps = dependencies({ 4415: VIDEO });

    const result = await execute(deps, { messages: ["4415"] });

    expect(deps.findMessages).toHaveBeenCalledWith("group-1", ["4415"]);
    expect(deps.forward).toHaveBeenCalledWith(expect.objectContaining({
      messageIds: [7877], target: { chatId: "-1001", messageThreadId: 7 },
    }));
    expect(deps.recordTimeline).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      contentText: "↪ Переслано #4415 от Филипп (@filnickname), 2026-12-25\n> [видео 0:39]\n> короче при mfg 3",
      telegramMessageIds: ["9001"],
    }));
    expect(result).toMatchObject({ delivered: true, sideEffectStatus: "completed" });
    expect(JSON.stringify(result)).not.toContain("7877");
  });

  it("sends every part of the chosen messages once, in the order Telegram asks for", async () => {
    const deps = dependencies({ 4415: VIDEO, 4320: ANSWER }, vi.fn().mockResolvedValue({ telegramMessageIds: ["1", "2", "3"] }));

    await execute(deps, { messages: ["4415", "#4320", "4415"] });

    expect(deps.forward.mock.calls[0]?.[0].messageIds).toEqual([7001, 7002, 7877]);
  });

  it("tells when Telegram left some of the messages out", async () => {
    const deps = dependencies({ 4415: VIDEO, 4320: ANSWER });

    expect(await execute(deps, { messages: ["4415", "4320"] })).toMatchObject({ delivered: true, notForwarded: 2 });
    // Later the history must not claim that all of it was forwarded.
    expect(deps.recordTimeline.mock.calls[0]?.[2].contentText).toContain("[Telegram переслал 1 из 3 сообщений, какие именно — неизвестно]");
  });

  it("refuses when Telegram forwarded nothing", async () => {
    const deps = dependencies({ 4415: VIDEO }, vi.fn().mockResolvedValue({ telegramMessageIds: [] }));

    await expect(execute(deps, { messages: ["4415"] })).rejects.toMatchObject({
      contract: { code: "AGENT_FORWARD_NOTHING_SENT", retryable: false, sideEffectStatus: "not_started" },
    });
    expect(deps.recordTimeline).not.toHaveBeenCalled();
  });

  it.each([
    ["a number this group does not hold", { messages: ["4415", "9999"] }, "AGENT_FORWARD_MESSAGE_NOT_FOUND"],
    ["no messages", { messages: [] }, "AGENT_FORWARD_INPUT_INVALID"],
    ["too many messages", { messages: Array.from({ length: 11 }, (_, index) => String(index + 1)) }, "AGENT_FORWARD_INPUT_INVALID"],
    ["something that is not a number", { messages: ["последнее"] }, "AGENT_FORWARD_INPUT_INVALID"],
    ["an unknown field", { chatId: "-1002", messages: ["4415"] }, "AGENT_FORWARD_INPUT_INVALID"],
  ])("stops on %s before sending anything", async (_name, input, code) => {
    const deps = dependencies({ 4415: VIDEO });

    await expect(execute(deps, input)).rejects.toMatchObject({ contract: { code, retryable: true, sideEffectStatus: "not_started" } });
    expect(deps.forward).not.toHaveBeenCalled();
  });

  it("does not work outside a group", async () => {
    const deps = dependencies({ 4415: VIDEO });

    await expect(execute(deps, { messages: ["4415"] }, { telegramChatId: "101", telegramChatType: "private" }))
      .rejects.toMatchObject({ contract: { code: "AGENT_FORWARD_GROUP_ONLY" } });
    expect(deps.forward).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed forward as possibly delivered", async () => {
    const deps = dependencies({ 4415: VIDEO }, vi.fn().mockRejectedValue(new AppError("AGENT_FORWARD_DELIVERY_AMBIGUOUS", "Не удалось подтвердить")));

    await expect(execute(deps, { messages: ["4415"] })).rejects.toMatchObject({
      contract: { code: "AGENT_FORWARD_DELIVERY_AMBIGUOUS", retryable: false, sideEffectStatus: "unknown" },
    });
  });
});
