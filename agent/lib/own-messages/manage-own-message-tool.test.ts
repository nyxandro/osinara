/**
 * The tool that corrects or deletes the agent's own messages (#641).
 *
 * Constructs covered:
 * - A correction goes through the layout of an answer, keeps the buttons of the message and replaces
 *   the text in the history, record numbers of links included; the model gets the previous text.
 * - An answer sent in parts keeps its number of parts; another number is refused before any edit.
 * - A deletion removes every part and leaves a mark in the history.
 * - Only the agent's own message of this chat; in an external group only for the person it answered
 *   and for the family.
 * - A refusal of Telegram says what to do; an unconfirmed edit may be repeated, a deletion may not.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../message-links/answer-messages.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../message-links/answer-messages.js")>(),
  withGroupMessageLinks: vi.fn(async (input: { markdown: string }) => input.markdown.replace("(#4415)", "(https://t.me/c/1/7877)")),
}));

import type { ToolContext } from "../../runtime/tool.js";
import { AppError } from "../app-error.js";
import { createManageOwnMessageTool } from "../tools/manage_own_message.js";
import type { OwnMessage } from "./own-message-repository.js";

const GROUP = {
  groupId: "group-1", groupType: "external", role: "external", telegramChatId: "-1001", telegramChatType: "supergroup",
  telegramConversationId: "conversation-1", telegramTimelineEntryId: "entry-now", telegramUserId: "202",
};
const PRIVATE = {
  groupId: "", role: "owner", telegramChatId: "101", telegramChatType: "private", telegramConversationId: "conversation-2",
  telegramTimelineEntryId: "entry-now", telegramUserId: "101",
};

const ANSWER: OwnMessage = {
  addresseeTelegramUserId: "202", contentText: "Стрим 5 января", number: "4966", own: true, record: { id: "entry-1", kind: "journal" },
  telegramMessageIds: ["8430"],
};

function context(attributes: Record<string, string>): ToolContext {
  const current = {
    attributes: Object.fromEntries(Object.entries({ familyId: "family-1", ...attributes }).filter(([, value]) => value !== "")),
    authenticator: "telegram", principalId: "user-1", principalType: attributes.role === "external" ? "service" : "user",
  };
  return {
    callId: "call-1",
    session: { auth: { current, initiator: null }, id: "session-1", turn: { id: "turn-1", sequence: 1 } },
  } as unknown as ToolContext;
}

function dependencies(message: OwnMessage | null = ANSWER, buttons: unknown = null) {
  return {
    buttons: { dismissForMessage: vi.fn(), findForMessage: vi.fn(async () => buttons), replaceMessage: vi.fn() },
    check: vi.fn(async (): Promise<string | undefined> => undefined),
    messages: { find: vi.fn(async () => message), recordDeletion: vi.fn(), recordEdit: vi.fn() },
    telegram: { delete: vi.fn(async () => undefined), edit: vi.fn(async () => ({ media: [] })) },
  };
}

const execute = async (deps: ReturnType<typeof dependencies>, input: unknown, attributes: Record<string, string> = GROUP) =>
  await createManageOwnMessageTool(deps as never).execute(input as never, context(attributes)) as Record<string, unknown>;

describe("manage_own_message edit", () => {
  it("replaces the message in the chat and in the history and returns the previous text", async () => {
    const deps = dependencies();

    const result = await execute(deps, { action: "edit", message: "#4966", text: "Стрим **6 января**, [Филипп просил](#4415)" });

    expect(deps.messages.find).toHaveBeenCalledWith({
      conversationId: "conversation-1", currentEntryId: "entry-now", forumTopicId: null, telegramChatId: "-1001", which: { kind: "number", number: "4966" },
    });
    expect(deps.telegram.edit).toHaveBeenCalledWith({
      chatId: "-1001", chunk: { format: "rich", media: [], text: "Стрим **6 января**, [Филипп просил](https://t.me/c/1/7877)" }, messageId: "8430",
    });
    expect(deps.messages.recordEdit).toHaveBeenCalledWith(ANSWER.record, "Стрим **6 января**, [Филипп просил](#4415)");
    expect(result).toMatchObject({ changed: "edited", message: "#4966", previousText: "Стрим 5 января" });
  });

  it.each([
    ["last", { kind: "last" }],
    ["replied", { kind: "replied" }],
  ])("finds the %s message without a number in a private chat", async (message, which) => {
    const deps = dependencies({ ...ANSWER, number: null });

    await execute(deps, { action: "edit", message, text: "Исправлено" }, PRIVATE);

    expect(deps.messages.find).toHaveBeenCalledWith(expect.objectContaining({ which }));
    expect(deps.telegram.edit).toHaveBeenCalledWith(expect.objectContaining({ chunk: { format: "plain", media: [], text: "Исправлено" } }));
  });

  it("keeps the waiting buttons under the new words and remembers those words for their press", async () => {
    const buttons = {
      buttons: [[{ text: "Да" }, { text: "Нет" }]], id: "set-1", messageFormat: "rich", status: "active", token: "token-1",
    };
    const deps = dependencies({ ...ANSWER, telegramMessageIds: ["8430", "8431"] }, buttons);

    await execute(deps, { action: "edit", message: "4966", text: "Первое\n[[split]]\nЗаказываем?" });

    expect(deps.telegram.edit).toHaveBeenCalledTimes(2);
    const [first, last] = deps.telegram.edit.mock.calls.map((call) => (call as unknown as [{ chunk: { text: string } }])[0].chunk.text);
    expect(first).toBe("Первое");
    // Words without markup go into a rich message literally, as in an answer with buttons.
    expect(last).toMatch(/^<p>Заказываем\?<\/p>\n\n<tg-button-row>.*data="rb:token-1:0".*Да/su);
    expect(deps.buttons.findForMessage).toHaveBeenCalledWith("-1001", "8431");
    expect(deps.buttons.replaceMessage).toHaveBeenCalledWith("set-1", "<p>Заказываем?</p>", []);
    expect(deps.messages.recordEdit).toHaveBeenCalledWith(ANSWER.record, "Первое\n\nЗаказываем?");
  });

  it("refuses a text that makes another number of messages before touching any", async () => {
    const deps = dependencies({ ...ANSWER, telegramMessageIds: ["8430", "8431"] });

    await expect(execute(deps, { action: "edit", message: "4966", text: "Одно сообщение" })).rejects.toMatchObject({
      contract: { code: "AGENT_OWN_MESSAGE_PARTS_MISMATCH", retryable: true, sideEffectStatus: "not_started" },
    });
    expect(deps.telegram.edit).not.toHaveBeenCalled();
  });

  it("returns the mistakes of the new text before touching the message", async () => {
    const deps = dependencies();
    deps.check.mockResolvedValue("Your answer was not delivered: the file is missing.");

    await expect(execute(deps, { action: "edit", message: "4966", text: "![](/workspace/group/gone.jpg)" })).rejects.toMatchObject({
      contract: { code: "AGENT_OWN_MESSAGE_TEXT_INVALID", correction: expect.stringContaining("the file is missing"), retryable: true },
    });
    expect(deps.telegram.edit).not.toHaveBeenCalled();
  });

  it("does not add answer buttons by an edit", async () => {
    const deps = dependencies();

    await expect(execute(deps, {
      action: "edit", message: "4966", text: "Берём?\n\n<tg-button-row><tg-button>Да</tg-button><tg-button>Нет</tg-button></tg-button-row>",
    })).rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_BUTTONS_UNSUPPORTED" } });
    expect(deps.telegram.edit).not.toHaveBeenCalled();
  });

  it.each([
    ["AGENT_OWN_MESSAGE_NOT_TEXT", false, "not_started"],
    ["AGENT_OWN_MESSAGE_GONE", false, "not_started"],
    ["AGENT_OWN_MESSAGE_UNCONFIRMED", true, "unknown"],
  ])("explains %s and leaves the history as it was", async (code, retryable, sideEffectStatus) => {
    const deps = dependencies();
    deps.telegram.edit.mockRejectedValue(new AppError(code, "причина"));

    await expect(execute(deps, { action: "edit", message: "4966", text: "Новый текст" }))
      .rejects.toMatchObject({ contract: { code, retryable, sideEffectStatus } });
    expect(deps.messages.recordEdit).not.toHaveBeenCalled();
  });
});

describe("manage_own_message half-way", () => {
  it("says that the first part is already new when a later one failed, and lets the same edit run again", async () => {
    const deps = dependencies({ ...ANSWER, telegramMessageIds: ["8430", "8431"] });
    deps.telegram.edit.mockResolvedValueOnce({ media: [] }).mockRejectedValueOnce(new AppError("AGENT_OWN_MESSAGE_REFUSED", "нет"));

    await expect(execute(deps, { action: "edit", message: "4966", text: "Первое\n[[split]]\nВторое" }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_PARTLY_CHANGED", retryable: true, sideEffectStatus: "unknown" } });
  });

  it.each(["edit", "delete"])("does not call a done %s a failure when only the history missed it", async (action) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const deps = dependencies();
    deps.messages.recordEdit.mockRejectedValue(new Error("no connection"));
    deps.messages.recordDeletion.mockRejectedValue(new Error("no connection"));

    expect(await execute(deps, { action, message: "4966", ...(action === "edit" ? { text: "Новый текст" } : {}) }))
      .toMatchObject({ changed: action === "edit" ? "edited" : "deleted", projectionCompleted: false });
    expect(String(log.mock.calls[0]?.[0])).toContain("AGENT_OWN_MESSAGE_PROJECTION_FAILED");
    log.mockRestore();
  });
});

describe("manage_own_message delete", () => {
  it("removes every part, its buttons and the text in the history", async () => {
    const deps = dependencies({ ...ANSWER, telegramMessageIds: ["8430", "8431"] });

    const result = await execute(deps, { action: "delete", message: "4966" });

    expect(deps.telegram.delete).toHaveBeenCalledWith({ chatId: "-1001", messageIds: ["8430", "8431"] });
    expect(deps.buttons.dismissForMessage).toHaveBeenCalledWith("-1001", "8431");
    expect(deps.messages.recordDeletion).toHaveBeenCalledWith(ANSWER.record);
    expect(result).toMatchObject({ changed: "deleted" });
  });

  it("does not repeat a deletion whose outcome is unknown", async () => {
    const deps = dependencies();
    deps.telegram.delete.mockRejectedValue(new AppError("AGENT_OWN_MESSAGE_UNCONFIRMED", "связь"));

    await expect(execute(deps, { action: "delete", message: "4966" }))
      .rejects.toMatchObject({ contract: { retryable: false, sideEffectStatus: "unknown" } });
    expect(deps.messages.recordDeletion).not.toHaveBeenCalled();
  });
});

describe("whose message may be changed", () => {
  it.each([
    ["a message this chat does not hold", null, "AGENT_OWN_MESSAGE_NOT_FOUND"],
    ["a message of a participant", { ...ANSWER, own: false }, "AGENT_OWN_MESSAGE_NOT_YOURS"],
  ])("refuses %s", async (_name, message, code) => {
    const deps = dependencies(message);

    await expect(execute(deps, { action: "delete", message: "4966" })).rejects.toMatchObject({ contract: { code, sideEffectStatus: "not_started" } });
    expect(deps.telegram.delete).not.toHaveBeenCalled();
  });

  it.each(["edit", "delete"])("does not let a stranger %s what was written for somebody else in an external group", async (action) => {
    const deps = dependencies({ ...ANSWER, addresseeTelegramUserId: "303" });

    await expect(execute(deps, { action, message: "4966", ...(action === "edit" ? { text: "Стрим отменён" } : {}) }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_NOT_FOR_YOU", retryable: false } });
    expect(deps.telegram.edit).not.toHaveBeenCalled();
    expect(deps.telegram.delete).not.toHaveBeenCalled();
  });

  it("lets the family change it, and anyone in the family's own group", async () => {
    const foreign = { ...ANSWER, addresseeTelegramUserId: "303" };
    expect(await execute(dependencies(foreign), { action: "delete", message: "4966" }, { ...GROUP, role: "owner" })).toMatchObject({ changed: "deleted" });
    expect(await execute(dependencies(foreign), { action: "delete", message: "4966" }, { ...GROUP, groupType: "family_private", role: "member" }))
      .toMatchObject({ changed: "deleted" });
  });

  it.each([
    [{ action: "edit", message: "4966" }], [{ action: "delete", message: "вчерашнее" }], [{ action: "delete", message: "4966", text: "x" }],
    [{ action: "edit", message: "4966", text: "  " }],
  ])("refuses the input %j", async (input) => {
    const deps = dependencies();
    await expect(execute(deps, input)).rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_INPUT_INVALID", retryable: true } });
    expect(deps.messages.find).not.toHaveBeenCalled();
  });
});
