/**
 * Which turns check the files of their answer.
 *
 * Constructs covered:
 * - A delegated child answers its parent, and a turn of another channel answers no chat: their file
 *   paths are text, never checked or resolved.
 * - Foreign letters in Russian text send a group's answer back; in a private chat it goes out as it is.
 */
import { describe, expect, it, vi } from "vitest";

const resolve = vi.hoisted(() => vi.fn());
vi.mock("./answer-file-resolution.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./answer-file-resolution.js")>(),
  answerFileResolver: { resolve },
}));

import { checkTelegramAnswer } from "./telegram-answer-files.js";

const text = "![](/workspace/personal/gone.jpg)";
const session = { auth: { current: undefined }, id: "session-1", turn: { id: "turn-1", sequence: 1 } };

describe("answer file check scope", () => {
  it("does not check the answer of a delegated child", async () => {
    const parent = { callId: "call-1", sessionId: "parent-session", turnId: "parent-turn" };

    expect(await checkTelegramAnswer({ channel: { kind: "telegram" }, session: { ...session, parent } as never, text })).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("sends an answer with a wrong Telegram tag back to the model", async () => {
    const notice = await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: session as never,
      text: "Созвон <tg-time at=\"2026-11-07T19:00\" format=\"wt\">суббота</tg-time>.",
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
    });

    expect(notice).toContain("Your answer was not delivered: its buttons cannot go out.");
    expect(notice).toContain("Telegram");
  });

  it("names every problem of the answer at once: its one return to the model must fix them all", async () => {
    const notice = await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: session as never,
      text: "Созвон <tg-time at=\"2026-11-07T19:00\" format=\"wt\">сб</tg-time>.\n\n" +
        "<tg-button-row><tg-button type=\"copy_text\" text=\"нигде\">📋 Код</tg-button></tg-button-row>",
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
    });
    if (checked) expect(notice).toContain("[restaurанный]");
    else expect(notice).toBeUndefined();
  });

  it("leaves a deliberate silence in a group alone", async () => {
    expect(await checkTelegramAnswer({
      channel: { kind: "telegram" },
      session: { ...session, auth: { current: { attributes: { telegramChatType: "supergroup" } } } } as never,
      text: "Ничего нового 所以 жду.\n<empty-delivery/>",
    })).toBeUndefined();
  });

  it("does not check the answer of a turn that answers no Telegram chat", async () => {
    expect(await checkTelegramAnswer({ channel: { kind: "subagent" }, session: session as never, text })).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });
});
