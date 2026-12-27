/**
 * Which turns check the files of their answer.
 *
 * Constructs covered:
 * - A delegated child answers its parent, and a turn of another channel answers no chat: their file
 *   paths are text, never checked or resolved.
 * - An offered reminder (#636) passes in a turn that may offer and goes back when its time has passed; any other
 *   turn's answer with one goes back too.
 * - Foreign letters in Russian text send a group's answer back; in a private chat it goes out as it is.
 * - A corrected answer goes back only over foreign letters left inside a Russian word.
 * - A new text of a message already sent (#641) is checked by the same rules, and the caller is told to call again
 *   rather than to write its answer again.
 */
import { describe, expect, it, vi } from "vitest";

const { measure, resolve } = vi.hoisted(() => ({ measure: vi.fn(), resolve: vi.fn() }));
vi.mock("./answer-file-resolution.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./answer-file-resolution.js")>(),
  answerFileResolver: { measure, resolve },
}));

const { timezoneOf } = vi.hoisted(() => ({ timezoneOf: vi.fn() }));
vi.mock("../reminder-offers/reminder-offer-context.js", () => ({ reminderOfferContextRepository: { timezoneOf } }));

import { checkTelegramAnswer, checkTelegramCorrection } from "./telegram-answer-files.js";

const text = "![](/workspace/personal/gone.jpg)";
const session = { auth: { current: undefined }, id: "session-1", turn: { id: "turn-1", sequence: 1 } };

describe("answer file check scope", () => {
  it("does not check the answer of a delegated child", async () => {
    const parent = { callId: "call-1", sessionId: "parent-session", turnId: "parent-turn" };

    expect(await checkTelegramAnswer({ channel: { kind: "telegram" }, session: { ...session, parent } as never, text, timesReturned: 0 })).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("sends an answer with a wrong Telegram tag back to the model", async () => {
    const notice = await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: session as never,
      text: "Созвон <tg-time at=\"2026-11-07T19:00\" format=\"wt\">суббота</tg-time>.",
      timesReturned: 0,
    });

    expect(notice).toContain("some Telegram tags in it are wrong");
    expect(notice).toContain("with its offset");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("sends an answer with refused buttons back to the model with the reason", async () => {
    const notice = await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: session as never,
      text: "Бот.\n\n<tg-button-row><tg-button type=\"url\" url=\"https://t.me/somebot?start=x\">🤖 Бот</tg-button></tg-button-row>",
      timesReturned: 0,
    });

    expect(notice).toContain("Your answer was not delivered: its buttons cannot go out.");
    expect(notice).toContain("Telegram");
  });

  it.each([
    ["ahead, in a turn that may offer", { reminderOffersShown: "true", telegramChatType: "private" }, "2099-01-08T10:00", undefined],
    ["in the past", { reminderOffersShown: "true", telegramChatType: "private" }, "2020-01-08T10:00", "прошедшее время 2020-01-08T10:00"],
    ["in a wake-up of a private chat", { telegramChatType: "private" }, "2099-01-08T10:00", "только под ответом на сообщение человека"],
    ["in a family group", { telegramChatType: "supergroup" }, "2099-01-08T10:00", "только под ответом на сообщение человека"],
  ])("checks an offered reminder %s (#636)", async (_name, attributes, at, expected) => {
    timezoneOf.mockResolvedValue("Europe/Moscow");
    const notice = await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: { ...session, auth: { current: { attributes: { ...attributes, telegramUserId: "101" } } } } as never,
      text: `Оплатить нужно до 10 января.\n\n<tg-button-row><tg-button type="remind" at="${at}" about="Оплатить садик">⏰</tg-button></tg-button-row>`,
      timesReturned: 0,
    });
    if (expected === undefined) expect(notice).toBeUndefined();
    else expect(notice).toContain(expected);
  });

  it("asks for one offered reminder when the answer carries two", async () => {
    timezoneOf.mockResolvedValue("Europe/Moscow");
    const button = (at: string) => `<tg-button-row><tg-button type="remind" at="${at}" about="Оплатить">⏰</tg-button></tg-button-row>`;
    const notice = await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: { ...session, auth: { current: { attributes: { reminderOffersShown: "true", telegramChatType: "private", telegramUserId: "101" } } } } as never,
      text: `Садик и полис.\n\n${button("2099-01-08T10:00")}\n${button("2099-02-08T10:00")}`,
      timesReturned: 0,
    });
    expect(notice).toContain("одна кнопка-напоминание");
  });

  it("does not lose a finished answer when the person's zone cannot be read", async () => {
    timezoneOf.mockRejectedValueOnce(new Error("database"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: { ...session, auth: { current: { attributes: { reminderOffersShown: "true", telegramChatType: "private", telegramUserId: "101" } } } } as never,
      text: "Срок 10 января.\n\n<tg-button-row><tg-button type=\"remind\" at=\"2020-01-08T10:00\" about=\"Садик\">⏰</tg-button></tg-button-row>",
      timesReturned: 0,
    })).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("AGENT_REMINDER_OFFER_CHECK_FAILED"));
    logged.mockRestore();
  });

  it("names every problem of the answer at once: only its first return to the model names them all", async () => {
    const notice = await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: session as never,
      text: "Созвон <tg-time at=\"2026-11-07T19:00\" format=\"wt\">сб</tg-time>.\n\n" +
        "<tg-button-row><tg-button type=\"copy_text\" text=\"нигде\">📋 Код</tg-button></tg-button-row>",
      timesReturned: 0,
    });

    expect(notice).toContain("Telegram tags");
    expect(notice).toContain("buttons cannot go out");
  });

  it.each([["supergroup", true], ["group", true], ["private", false]])("checks foreign letters in a %s: %s", async (telegramChatType, checked) => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const notice = await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: { ...session, auth: { current: { attributes: { telegramChatType } } } } as never,
      text: "Есть уютный restaurанный дворик.",
      timesReturned: 0,
    });
    if (checked) expect(notice).toContain("[restaurанный]");
    else expect(notice).toBeUndefined();
  });

  it.each([
    ["foreign letters inside a Russian word", "supergroup", "да не糊ню я тебя", "[не糊ню]"],
    ["Latin letters inside a Russian word", "group", "это заintroductory часть", "[заintroductory]"],
    ["a foreign word by itself", "supergroup", "Спасибо по-китайски 谢谢, читается «сесе».", undefined],
    ["a file that cannot go", "supergroup", text, undefined],
    ["a private chat", "private", "да не糊ню я тебя", undefined],
  ])("checks a corrected answer again: %s", async (_name, telegramChatType, corrected, expected) => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const notice = await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: { ...session, auth: { current: { attributes: { telegramChatType } } } } as never,
      text: corrected,
      timesReturned: 1,
    });
    if (expected === undefined) expect(notice).toBeUndefined();
    else expect(notice).toContain(expected);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("does not return a private question's answer a second time", async () => {
    const answer = {
      channel: { kind: "private-question" },
      session: { ...session, auth: { current: { attributes: { telegramChatType: "supergroup" } } } } as never,
      text: "не糊ню <tg-time at=\"2026-11-07T19:00\" format=\"wt\">сб</tg-time>",
    };
    expect(await checkTelegramAnswer({ ...answer, timesReturned: 0 } as never)).toContain("Telegram tags");
    expect(await checkTelegramAnswer({ ...answer, timesReturned: 1 } as never)).toBeUndefined();
  });

  it("leaves a deliberate silence in a group alone", async () => {
    expect(await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: { ...session, auth: { current: { attributes: { telegramChatType: "supergroup" } } } } as never,
      text: "Ничего нового 所以 жду.\n<empty-delivery/>",
      timesReturned: 0,
    })).toBeUndefined();
  });

  it("does not check the answer of a turn that answers no Telegram chat", async () => {
    expect(await checkTelegramAnswer({ channel: { kind: "subagent" }, session: session as never, text, timesReturned: 0 })).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("does not lose a finished answer when the messages it names cannot be looked up", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const attributes = { groupId: "group-1", telegramChatId: "-1003141219398", telegramChatType: "supergroup" };

    // No database in a unit test: the lookup itself fails.
    expect(await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: { ...session, auth: { current: { attributes }, initiator: null } } as never,
      text: "[вот он](#4415)",
      timesReturned: 0,
    })).toBeUndefined();
    expect(String(log.mock.calls[0]?.[0])).toContain("AGENT_ANSWER_MESSAGES_CHECK_FAILED");
    log.mockRestore();
  });
});

describe("the check of a corrected message", () => {
  const group = { ...session, auth: { current: { attributes: { telegramChatType: "supergroup" } } } };
  const correction = async (corrected: string) =>
    await checkTelegramCorrection({ channel: { kind: "telegram" }, session: group as never, text: corrected });

  it("speaks of the call, whatever is wrong with the text", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    measure.mockResolvedValue({ ok: false, problem: "not_found" });
    const notice = await correction([
      "Созвон <tg-time at=\"2026-11-07T19:00\" format=\"wt\">суббота</tg-time>, да не糊ню я тебя.", text,
      "<tg-button-row><tg-button type=\"url\" url=\"https://t.me/somebot?start=x\">🤖 Бот</tg-button></tg-button-row>",
    ].join("\n\n"));

    for (const problem of ["Telegram tags", "buttons cannot go out", "some files in it", "[не糊ню]"]) expect(notice).toContain(problem);
    expect(notice).toContain("all edit again with the whole corrected text");
    expect(notice).not.toMatch(/your answer|the whole answer/iu);
  });

  it("leaves a foreign word by itself to the model: a refused call would have no second round", async () => {
    expect(await correction("Слово 糊 значит «клей».")).toBeUndefined();
    expect(await correction("Стрим 6 января")).toBeUndefined();
  });
});
