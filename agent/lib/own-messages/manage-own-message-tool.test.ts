/**
 * The tool that corrects or deletes the agent's own messages (#641).
 *
 * Constructs covered:
 * - A correction goes through the layout of an answer, keeps the buttons of the message and replaces
 *   the text in the history, record numbers of links included; the model gets the previous text.
 * - An answer sent in parts keeps its number of parts; another number is refused before any edit.
 * - An answer to somebody is never written over an old message, which the model did when asked to reply.
 * - A deletion removes every part and leaves a mark in the history. It cannot be undone, so a message named by number is
 *   deleted only when it begins with the words the model gives for it; otherwise the model learns the right number.
 * - Only in a turn a person started, and only the agent's own message of this chat; in an external group only for the person it answered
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
import type { OwnMessage, RecentOwnMessage } from "./own-message-repository.js";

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
    buttons: { dismissForMessage: vi.fn(), findForMessage: vi.fn(async () => buttons), replaceMessage: vi.fn(), settle: vi.fn() },
    check: vi.fn(async (): Promise<string | undefined> => undefined),
    messages: { find: vi.fn(async () => message), recent: vi.fn(async (): Promise<readonly RecentOwnMessage[]> => []), recordDeletion: vi.fn(), recordEdit: vi.fn() },
    pause: vi.fn(async () => undefined),
    telegram: { delete: vi.fn(async () => ({ removed: 1 })), edit: vi.fn(async (): Promise<{ media: unknown[] | null }> => ({ media: [] })) },
  };
}

const recent = (number: string, contentText: string, addresseeTelegramUserId: string | null = "101"): RecentOwnMessage => ({ addresseeTelegramUserId, contentText, number });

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
    expect(deps.messages.recordEdit).toHaveBeenCalledWith(ANSWER, "-1001", "Стрим **6 января**, [Филипп просил](#4415)");
    expect(result).toMatchObject({ changed: "edited", message: "#4966", previousText: "Стрим 5 января" });
  });

  it.each([
    ["last", { kind: "last" }],
    ["pointed", { kind: "replied" }],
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
    expect(deps.messages.recordEdit).toHaveBeenCalledWith(expect.objectContaining({ number: "4966" }), "-1001", "Первое\n\nЗаказываем?");
    expect(deps.buttons.settle).not.toHaveBeenCalled();
  });

  it("writes the caption again when the buttons were dismissed while the edit was on its way", async () => {
    const buttons = { buttons: [[{ text: "Да" }]], id: "set-1", messageFormat: "rich", status: "active", token: "token-1" };
    const deps = dependencies(ANSWER, buttons);
    const dismissed = { ...buttons, messageText: "<p>Берём?</p>", status: "dismissed" };
    deps.buttons.findForMessage.mockResolvedValueOnce(buttons).mockResolvedValueOnce(dismissed);

    await execute(deps, { action: "edit", message: "4966", text: "Берём?" });

    expect(deps.buttons.settle).toHaveBeenCalledWith(dismissed);
  });

  it("keeps the link button of a choice already made and drops its caption", async () => {
    const deps = dependencies(ANSWER, {
      buttons: [[{ text: "Да" }], [{ text: "Меню", url: "https://example.com/menu" }]], id: "set-1", messageFormat: "rich", status: "selected", token: "token-1",
    });

    await execute(deps, { action: "edit", message: "4966", text: "Столик на 19:00" });

    const text = (deps.telegram.edit.mock.calls as unknown as Array<[{ chunk: { text: string } }]>)[0]![0].chunk.text;
    expect(text).toContain("https://example.com/menu");
    expect(text).not.toContain("rb:");
  });

  it("does not leave a waiting copy button with a text the message no longer has", async () => {
    const deps = dependencies(ANSWER, {
      buttons: [[{ text: "Да" }], [{ copyText: "SUMMER25", text: "Скопировать" }]], id: "set-1", messageFormat: "rich", status: "active", token: "token-1",
    });

    await expect(execute(deps, { action: "edit", message: "4966", text: "Промокод WINTER26, берём?" }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_BUTTONS_OUTDATED", correction: expect.stringContaining("SUMMER25") } });
    expect(deps.telegram.edit).not.toHaveBeenCalled();
  });

  it("keeps the files the buttons know when Telegram says nothing changed", async () => {
    const buttons = { buttons: [[{ text: "Да" }]], id: "set-1", messageFormat: "rich", status: "active", token: "token-1" };
    const deps = dependencies(ANSWER, buttons);
    deps.telegram.edit.mockResolvedValue({ media: null });

    await execute(deps, { action: "edit", message: "4966", text: "Берём?" });

    expect(deps.buttons.replaceMessage).toHaveBeenCalledWith("set-1", "<p>Берём?</p>", null);
  });

  it("asks for a shorter text when one message became two", async () => {
    const deps = dependencies();

    await expect(execute(deps, { action: "edit", message: "4966", text: "Первое\n[[split]]\nВторое" })).rejects.toMatchObject({
      contract: { code: "AGENT_OWN_MESSAGE_PARTS_MISMATCH", correction: expect.stringContaining("Сократи text или убери строку [[split]]") },
    });
  });

  it("does not put the service line of silence into the chat", async () => {
    const deps = dependencies();

    await expect(execute(deps, { action: "edit", message: "4966", text: "<empty-delivery/>" }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_TEXT_INVALID" } });
    expect(deps.telegram.edit).not.toHaveBeenCalled();
  });

  it("repeats an edit once when its outcome is unknown: the same edit leaves the same message", async () => {
    const deps = dependencies();
    deps.telegram.edit.mockRejectedValueOnce(new AppError("AGENT_OWN_MESSAGE_UNCONFIRMED", "связь"));

    expect(await execute(deps, { action: "edit", message: "4966", text: "Новый текст" })).toMatchObject({ changed: "edited" });
    expect(deps.telegram.edit).toHaveBeenCalledTimes(2);
    expect(deps.pause).toHaveBeenCalledTimes(1);
  });

  it("marks the message as gone in the history when a person removed it", async () => {
    const deps = dependencies();
    deps.telegram.edit.mockRejectedValue(new AppError("AGENT_OWN_MESSAGE_GONE", "нет"));

    await expect(execute(deps, { action: "edit", message: "last", text: "Новый текст" })).rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_GONE" } });
    expect(deps.messages.recordDeletion).toHaveBeenCalledWith(ANSWER, "-1001");
  });

  it("does not call an answer gone when only one of its parts was removed", async () => {
    const deps = dependencies({ ...ANSWER, telegramMessageIds: ["8430", "8431"] });
    deps.telegram.edit.mockRejectedValue(new AppError("AGENT_OWN_MESSAGE_GONE", "нет"));

    await expect(execute(deps, { action: "edit", message: "4966", text: "Первое\n[[split]]\nВторое" }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_GONE" } });
    expect(deps.messages.recordDeletion).not.toHaveBeenCalled();
  });

  it.each([
    ["a line that places an answer", "Стрим 5 января", "[[reply:#1437]]\nСтрим 6 января"],
    ["no word of a message it would replace", "Кто идёт на каток 28 декабря: Аня, Борис, Филипп, Сергей с сыном", "@filippok, плацкарт поезда 112 стоит 2 340 рублей, смотри расписание вокзала"],
  ])("does not let an answer to somebody replace an old message: %s", async (_name, contentText, text) => {
    const deps = dependencies({ ...ANSWER, contentText });

    await expect(execute(deps, { action: "edit", message: "last", text })).rejects.toMatchObject({
      contract: { code: "AGENT_OWN_MESSAGE_TEXT_UNRELATED", correction: expect.stringContaining("обычным ответом"), sideEffectStatus: "not_started" },
    });
    expect(deps.telegram.edit).not.toHaveBeenCalled();
  });

  it.each([
    ["Кто идёт на каток 28 декабря: Аня, Борис, Филипп, Сергей с сыном", "Отменено"],
    ["Да", "Нет, встречаемся завтра вечером возле главного входа вокзала"],
    ["Каток переносим на воскресенье, встречаемся возле входа, коньки возьмём там", "Катаемся в субботу: сбор у входа, коньки есть на месте, горячий чай с собой"],
  ])("lets a correction be as short or as different as it has to be: «%s»", async (contentText, text) => {
    expect(await execute(dependencies({ ...ANSWER, contentText }), { action: "edit", message: "last", text })).toMatchObject({ changed: "edited" });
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
    ["AGENT_OWN_MESSAGE_UNCONFIRMED", false, "unknown"],
  ])("explains %s and leaves the history as it was", async (code, retryable, sideEffectStatus) => {
    const deps = dependencies();
    deps.telegram.edit.mockRejectedValue(new AppError(code, "причина"));

    await expect(execute(deps, { action: "edit", message: "4966", text: "Новый текст" }))
      .rejects.toMatchObject({ contract: { code, retryable, sideEffectStatus } });
    expect(deps.messages.recordEdit).not.toHaveBeenCalled();
  });
});

describe("manage_own_message half-way", () => {
  it("says that the first part is already new when a later one failed", async () => {
    const deps = dependencies({ ...ANSWER, telegramMessageIds: ["8430", "8431"] });
    deps.telegram.edit.mockResolvedValueOnce({ media: [] }).mockRejectedValueOnce(new AppError("AGENT_OWN_MESSAGE_REFUSED", "нет") as never);

    await expect(execute(deps, { action: "edit", message: "4966", text: "Первое\n[[split]]\nВторое" }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_PARTLY_CHANGED", retryable: false, sideEffectStatus: "unknown" } });
  });

  it.each(["edit", "delete"])("does not call a done %s a failure when only the history missed it", async (action) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const deps = dependencies();
    deps.messages.recordEdit.mockRejectedValue(new Error("no connection"));
    deps.messages.recordDeletion.mockRejectedValue(new Error("no connection"));

    expect(await execute(deps, { action, message: "4966", ...(action === "edit" ? { text: "Новый текст" } : { startsWith: "Стрим" }) }))
      .toMatchObject({ changed: action === "edit" ? "edited" : "deleted", projectionCompleted: false });
    expect(String(log.mock.calls[0]?.[0])).toContain("AGENT_OWN_MESSAGE_PROJECTION_FAILED");
    log.mockRestore();
  });
});

describe("manage_own_message delete", () => {
  it("removes every part, its buttons and the text in the history", async () => {
    const deps = dependencies({ ...ANSWER, telegramMessageIds: ["8430", "8431"] });

    const result = await execute(deps, { action: "delete", message: "4966", startsWith: "Стрим 5" });

    expect(deps.telegram.delete).toHaveBeenCalledWith({ chatId: "-1001", messageIds: ["8430", "8431"] });
    expect(deps.buttons.dismissForMessage).toHaveBeenCalledWith("-1001", "8431");
    expect(deps.messages.recordDeletion).toHaveBeenCalledWith(expect.objectContaining({ number: "4966" }), "-1001");
    // Told once: if it was the wrong message, its words can still be sent again.
    expect(result).toMatchObject({ changed: "deleted", previousText: "Стрим 5 января" });
  });

  it("does not claim a deletion when the message was already gone", async () => {
    const deps = dependencies();
    deps.telegram.delete.mockResolvedValue({ removed: 0 });

    expect(await execute(deps, { action: "delete", message: "last" })).toMatchObject({ changed: "already_gone" });
    expect(deps.messages.recordDeletion).toHaveBeenCalled();
  });

  it("does not repeat a deletion whose outcome is unknown", async () => {
    const deps = dependencies();
    deps.telegram.delete.mockRejectedValue(new AppError("AGENT_OWN_MESSAGE_UNCONFIRMED", "связь"));

    await expect(execute(deps, { action: "delete", message: "4966", startsWith: "Стрим" }))
      .rejects.toMatchObject({ contract: { retryable: false, sideEffectStatus: "unknown" } });
    expect(deps.messages.recordDeletion).not.toHaveBeenCalled();
  });

  it.each([
    ["names the one that begins so", [recent("2097", "Дописала: завтра в семь")], "2097"],
    ["lists those that begin so", [recent("2097", "Дописала: завтра"), recent("2050", "**Дописала**: вчера")], "2097, 2050"],
    ["asks for a reply when none begins so", [recent("2095", "Каток в 12:00")], "реплаем"],
  ])("deletes nothing when another message stands under the number and %s", async (_name, messages, hint) => {
    const deps = dependencies({ ...ANSWER, contentText: "Сегодня после 15:00 пришло одно письмо", number: "2099" });
    deps.messages.recent.mockResolvedValue(messages);

    await expect(execute(deps, { action: "delete", message: "2099", startsWith: "Дописала" }, PRIVATE)).rejects.toMatchObject({
      contract: {
        code: "AGENT_OWN_MESSAGE_OTHER_TEXT", correction: expect.stringContaining(hint), reason: expect.stringContaining("Сегодня после 15:00"),
        retryable: true, sideEffectStatus: "not_started",
      },
    });
    expect(deps.messages.recent).toHaveBeenCalledWith("conversation-2");
    expect(deps.telegram.delete).not.toHaveBeenCalled();
    expect(deps.messages.recordDeletion).not.toHaveBeenCalled();
  });

  it.each([["a person's message", { ...ANSWER, own: false }], ["nothing", null]])("names the right one when %s stands under a missed number", async (_name, message) => {
    const deps = dependencies(message);
    deps.messages.recent.mockResolvedValue([recent("2097", "Дописала: завтра в семь")]);

    await expect(execute(deps, { action: "delete", message: "2098", startsWith: "Дописала" }, PRIVATE)).rejects.toMatchObject({
      contract: { code: "AGENT_OWN_MESSAGE_OTHER_TEXT", correction: expect.stringContaining("2097"), retryable: true },
    });
  });

  it("does not trust a number guessed in a private chat when two messages begin alike, and trusts the one a group shows", async () => {
    const alike = [recent("2099", "Доброе утро! Почта", "202"), recent("2090", "Доброе утро! Погода", "202")];
    const message = { ...ANSWER, contentText: "Доброе утро! Почта", number: "2099" };
    const guessed = dependencies(message);
    guessed.messages.recent.mockResolvedValue(alike);
    await expect(execute(guessed, { action: "delete", message: "2099", startsWith: "Доброе утро" }, PRIVATE))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_SEVERAL_MATCH", reason: expect.stringContaining("2099, 2090") } });
    expect(guessed.telegram.delete).not.toHaveBeenCalled();
    expect(await execute(guessed, { action: "delete", message: "2099", startsWith: "Доброе утро! Почта" }, PRIVATE)).toMatchObject({ changed: "deleted" });

    const shown = dependencies(message);
    shown.messages.recent.mockResolvedValue(alike);
    expect(await execute(shown, { action: "delete", message: "2099", startsWith: "Доброе утро" })).toMatchObject({ changed: "deleted" });
  });

  it("names to a stranger only what answered them", async () => {
    const deps = dependencies();
    deps.messages.recent.mockResolvedValue([recent("5001", "Каток в 12:00", "303"), recent("4990", "Каток закрыт", "202")]);

    const refused = await execute(deps, { action: "delete", message: "4966", startsWith: "Каток" }).then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ contract: { correction: expect.stringContaining("4990") } });
    expect(String(refused)).not.toContain("5001");
  });

  it("says that nothing was deleted when the history cannot be read", async () => {
    const deps = dependencies();
    deps.messages.recent.mockRejectedValue(new Error("no connection"));

    await expect(execute(deps, { action: "delete", message: "4966", startsWith: "Каток" }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_LOOKUP_FAILED", retryable: false, sideEffectStatus: "not_started" } });
    expect(deps.telegram.delete).not.toHaveBeenCalled();
  });

  it("does not delete the last message when a scenario's one has come after the one the model means", async () => {
    const deps = dependencies({ ...ANSWER, contentText: "Доброе утро! Почта за ночь", number: null });

    await expect(execute(deps, { action: "delete", message: "last", startsWith: "Стрим 5 января" }, PRIVATE))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_OTHER_TEXT", reason: expect.stringContaining("Доброе утро") } });
    expect(deps.telegram.delete).not.toHaveBeenCalled();
  });

  it("believes a person's reply without comparing words: it may stand under a later part of a long answer", async () => {
    const deps = dependencies({ ...ANSWER, telegramMessageIds: ["8430", "8431"] });

    expect(await execute(deps, { action: "delete", message: "pointed", startsWith: "Вторая часть" })).toMatchObject({ changed: "deleted" });
  });
});

describe("whose message may be changed", () => {
  it.each(["edit", "delete"])("does not %s anything in a turn no person started: a letter may have woken it (#637)", async (action) => {
    const deps = dependencies();
    const input = { action, message: "last", ...(action === "edit" ? { text: "Счёт теперь другой" } : {}) };

    await expect(execute(deps, input, { ...PRIVATE, conversationScheduleId: "schedule-1", conversationScheduleRunId: "run-1" }))
      .rejects.toMatchObject({ code: "AGENT_OWN_MESSAGE_NEEDS_PERSON" });
    expect(deps.messages.find).not.toHaveBeenCalled();
  });

  it("sends a model that only wanted to answer somebody back to its own words", async () => {
    await expect(execute(dependencies(null), { action: "edit", message: "pointed", text: "Филипп, билет 2 340 ₽" }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_NOT_FOUND", correction: expect.stringContaining("обычным ответом") } });
  });

  it("does not ask for a reply from a person who has just replied", async () => {
    await expect(execute(dependencies(null), { action: "delete", message: "pointed" }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_NOT_FOUND", correction: expect.not.stringContaining("реплаем") } });
  });

  it.each([
    ["a message this chat does not hold", null, "AGENT_OWN_MESSAGE_NOT_FOUND"],
    ["a message of a participant", { ...ANSWER, own: false }, "AGENT_OWN_MESSAGE_NOT_YOURS"],
  ])("refuses %s", async (_name, message, code) => {
    const deps = dependencies(message);

    await expect(execute(deps, { action: "delete", message: "4966", startsWith: "Стрим" })).rejects.toMatchObject({ contract: { code, sideEffectStatus: "not_started" } });
    expect(deps.telegram.delete).not.toHaveBeenCalled();
  });

  it.each(["edit", "delete"])("does not let a stranger %s what was written for somebody else in an external group", async (action) => {
    const deps = dependencies({ ...ANSWER, addresseeTelegramUserId: "303" });

    await expect(execute(deps, { action, message: "4966", ...(action === "edit" ? { text: "Стрим отменён" } : { startsWith: "Другое" }) }))
      .rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_NOT_FOR_YOU", retryable: false } });
    expect(deps.telegram.edit).not.toHaveBeenCalled();
    expect(deps.telegram.delete).not.toHaveBeenCalled();
  });

  it("lets the family change it, and anyone in the family's own group", async () => {
    const foreign = { ...ANSWER, addresseeTelegramUserId: "303" };
    expect(await execute(dependencies(foreign), { action: "delete", message: "4966", startsWith: "Стрим" }, { ...GROUP, role: "owner" })).toMatchObject({ changed: "deleted" });
    expect(await execute(dependencies(foreign), { action: "delete", message: "4966", startsWith: "Стрим" }, { ...GROUP, groupType: "family_private", role: "member" }))
      .toMatchObject({ changed: "deleted" });
  });

  it.each([
    [{ action: "edit", message: "4966" }], [{ action: "delete", message: "вчерашнее" }], [{ action: "delete", message: "4966", text: "x" }],
    [{ action: "delete", message: "4966" }], [{ action: "delete", message: "4966", startsWith: " " }],
    [{ action: "edit", message: "4966", text: "  " }],
  ])("refuses the input %j", async (input) => {
    const deps = dependencies();
    await expect(execute(deps, input)).rejects.toMatchObject({ contract: { code: "AGENT_OWN_MESSAGE_INPUT_INVALID", retryable: true } });
    expect(deps.messages.find).not.toHaveBeenCalled();
  });
});
