/**
 * Reply buttons on the messages they go out with.
 *
 * Constructs covered:
 * - Buttons the model wrote are recorded with the exact text of the last message, written into it
 *   as Telegram markup with the set's own token, and activated under the delivered message.
 * - Buttons go only to the person the turn answers, in the chat of the turn, outside external
 *   groups; refused markup and buttons in an interim note are reported, never delivered.
 * - Any failure of their bookkeeping lets the answer or the reminder go out without them, and so
 *   does Telegram refusing the message that carries them: it goes again without the buttons, which
 *   are discarded and never activated. Any other failure of the send is not retried.
 * - A message that went with a line in place of each file Telegram refused keeps its buttons, and
 *   its set records those delivered words: the later edit that removes the buttons rewrites them,
 *   not a text naming files the message does not have (#476).
 * - A reminder's buttons ride on a rich message that keeps its text literal.
 * - An offered reminder (#636) goes out with its date and the person's zone; when it cannot, the answer goes out
 *   without it and keeps its links, and nothing waits for a press.
 * - The buttons of a question or a tip for a new person wait for the tap (#660).
 * - Link and copy buttons need no addressee and no set: alone they go out in any chat, and beside
 *   answers that cannot go out they go out by themselves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../app-error.js";

const REFUSAL = new AppError("AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED", "Telegram не принял форматированный ответ", {
  details: { description: "Bad Request: BUTTON_TEXT_INVALID", providerStatus: 400 },
});
const SENT = { chatType: "private" as const, messageId: "601" };

const repository = vi.hoisted(() => ({
  activate: vi.fn(),
  activateForTurn: vi.fn(),
  discard: vi.fn(),
  replaceMessageText: vi.fn(),
  stageForReminder: vi.fn(),
  stageForTurn: vi.fn(),
}));
vi.mock("./reply-button-repository.js", () => ({ replyButtonRepository: repository }));

const raisedInTurn = vi.hoisted(() => vi.fn(async () => false));
vi.mock("../acquaintance/acquaintance-repository.js", () => ({ acquaintanceRepository: { raisedInTurn } }));

const { timezoneOf } = vi.hoisted(() => ({ timezoneOf: vi.fn() }));
vi.mock("../reminder-offers/reminder-offer-context.js", () => ({ reminderOfferContextRepository: { timezoneOf } }));

const { reminderReplyButtons, reportUndeliveredReplyButtons, turnReplyButtons } = await import("./reply-button-delivery.js");

const TOKEN = "AbCdEfGhIjKlMnOpQrStUv";
const ROWS = [[{ color: "green" as const, text: "✅ Да" }, { text: "Нет" }]];
const SET = { buttons: ROWS, id: "set-1", token: TOKEN };
const ATTRIBUTES = { telegramChatId: "101", telegramChatType: "private", telegramUserId: "101" };
const TURN = {
  agentSessionId: "session-1",
  agentTurnId: "turn-1",
  attributes: ATTRIBUTES,
  found: { error: null, rows: ROWS },
  telegramChatId: "101",
};
const CHUNK = { format: "rich" as const, text: "Оформляем?" };
const MARKUP = `<tg-button-row><tg-button type="callback_data" data="rb:${TOKEN}:0" style="success">✅ Да</tg-button>` +
  `<tg-button type="callback_data" data="rb:${TOKEN}:1">Нет</tg-button></tg-button-row>`;
const LINK = { text: "🌐 Меню", url: "https://example.com/menu" };
const COPY = { copyText: "SUMMER25", text: "📋 Промокод" };
const UTILITY_MARKUP = `<tg-button-row><tg-button type="url" url="https://example.com/menu">🌐 Меню</tg-button>` +
  `<tg-button type="copy_text" text="SUMMER25">📋 Промокод</tg-button></tg-button-row>`;
const EXTERNAL = { ...ATTRIBUTES, groupType: "external", telegramChatId: "-100555", telegramChatType: "supergroup" };

afterEach(() => {
  vi.restoreAllMocks();
});

function loggedCodes(): unknown[] {
  return vi.mocked(console.error).mock.calls.map(([line]) => JSON.parse(String(line)).code);
}

describe("reply buttons on a turn's final answer", () => {
  beforeEach(() => {
    for (const fn of Object.values(repository)) fn.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  describe("an offered reminder", () => {
    const REMIND = { remind: { about: "Продлить полис", at: "2099-12-28T10:00" }, text: "⏰ Напомнить" };
    const OFFERING = { ...ATTRIBUTES, reminderOffersShown: "true" };
    beforeEach(() => {
      timezoneOf.mockReset().mockResolvedValue("Europe/Moscow");
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      repository.stageForTurn.mockImplementation(async (input: { buttons: unknown }) => ({ ...SET, buttons: input.buttons }));
    });

    it("goes out dated for the person it is offered to", async () => {
      const post = vi.fn().mockResolvedValue(SENT);
      await turnReplyButtons({ ...TURN, attributes: OFFERING, found: { error: null, rows: [[REMIND]] } })!.sendLast(CHUNK, post);
      expect(timezoneOf).toHaveBeenCalledWith("101");
      expect(repository.stageForTurn).toHaveBeenCalledWith(expect.objectContaining({
        buttons: [[{ remind: { ...REMIND.remind, timezone: "Europe/Moscow" }, text: "⏰ Напомнить 28 декабря 2099 в 10:00" }]],
      }));
      expect(post).toHaveBeenCalledWith(expect.stringContaining(`data="rb:${TOKEN}:0">⏰ Напомнить 28 декабря 2099 в 10:00</tg-button>`));
    });

    it("is left out without a zone: the answer goes as it is, its link stays, and nothing is staged", async () => {
      timezoneOf.mockResolvedValue(null);
      const post = vi.fn().mockResolvedValue(SENT);
      await turnReplyButtons({ ...TURN, attributes: OFFERING, found: { error: null, rows: [[REMIND]] } })!.sendLast(CHUNK, post);
      expect(post).toHaveBeenLastCalledWith(CHUNK.text);
      await turnReplyButtons({ ...TURN, attributes: OFFERING, found: { error: null, rows: [[REMIND], [LINK]] } })!.sendLast(CHUNK, post);
      expect(post).toHaveBeenLastCalledWith(`${CHUNK.text}\n\n<tg-button-row><tg-button type="url" url="https://example.com/menu">🌐 Меню</tg-button></tg-button-row>`);
      expect(repository.stageForTurn).not.toHaveBeenCalled();
    });

    it("is left out in a turn that was not told what had been offered, such as a wake-up", async () => {
      const post = vi.fn().mockResolvedValue(SENT);
      await turnReplyButtons({ ...TURN, found: { error: null, rows: [[REMIND]] } })!.sendLast(CHUNK, post);
      expect(post).toHaveBeenLastCalledWith(CHUNK.text);
      expect(repository.stageForTurn).not.toHaveBeenCalled();
    });

    it("leaves the question its answers when both were written", async () => {
      await turnReplyButtons({ ...TURN, attributes: OFFERING, found: { error: null, rows: [...ROWS, [REMIND]] } })!.sendLast(CHUNK, vi.fn().mockResolvedValue(SENT));
      expect(repository.stageForTurn).toHaveBeenCalledWith(expect.objectContaining({ buttons: ROWS }));
    });
  });

  it("records the last message, writes the buttons into it and activates them under it", async () => {
    repository.stageForTurn.mockResolvedValue(SET);
    const attachment = turnReplyButtons(TURN)!;
    const post = vi.fn().mockResolvedValue(SENT);

    await expect(attachment.sendLast(CHUNK, post)).resolves.toBe(SENT);
    await attachment.afterDelivery([{ messageId: "600" }, { messageId: "601" }]);

    expect(post.mock.calls).toEqual([[`Оформляем?\n\n${MARKUP}`]]);
    expect(repository.replaceMessageText).not.toHaveBeenCalled();

    expect(repository.stageForTurn).toHaveBeenCalledWith({
      addresseeTelegramUserId: "101",
      agentSessionId: "session-1",
      agentTurnId: "turn-1",
      buttons: ROWS,
      messageText: "Оформляем?",
      telegramChatId: "101",
      telegramChatType: "private",
      token: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/u),
    });
    expect(repository.activateForTurn).toHaveBeenCalledWith("turn-1", "601", []);
  });

  it("lets the buttons of a question to a new person wait for the tap (#660)", async () => {
    repository.stageForTurn.mockResolvedValue(SET);
    raisedInTurn.mockResolvedValueOnce(true);

    await turnReplyButtons(TURN)!.sendLast(CHUNK, vi.fn().mockResolvedValue(SENT));

    expect(raisedInTurn).toHaveBeenCalledWith("turn-1");
    expect(repository.stageForTurn).toHaveBeenCalledWith(expect.objectContaining({
      buttons: ROWS.map((row) => row.map((button) => ({ ...button, stay: true }))),
    }));
  });

  it("keeps the files of the message its buttons went out under", async () => {
    const media = [{ fileId: "photo-file", id: "f0", kind: "photo" as const }];

    await turnReplyButtons(TURN)!.afterDelivery([{ messageId: "600" }, { media, messageId: "601" }]);

    expect(repository.activateForTurn).toHaveBeenCalledWith("turn-1", "601", media);
  });

  it("activates the buttons of an answer whose delivery a replay found already done", async () => {
    await turnReplyButtons(TURN)!.afterDelivery([{ messageId: "601" }]);

    expect(repository.stageForTurn).not.toHaveBeenCalled();
    expect(repository.activateForTurn).toHaveBeenCalledWith("turn-1", "601", []);
  });

  it("offers no buttons when the turn wrote none", () => {
    expect(turnReplyButtons({ ...TURN, found: undefined })).toBeNull();
  });

  it("reports refused markup and delivers the answer without buttons", () => {
    const error = new AppError("AGENT_REPLY_BUTTONS_INVALID", "Нужно от 1 до 6 кнопок");

    expect(turnReplyButtons({ ...TURN, found: { error, rows: null } })).toBeNull();
    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_REFUSED"]);
  });

  it.each([
    ["an external group", { ...ATTRIBUTES, groupType: "external", telegramChatType: "supergroup" }],
    ["a group of no known kind", { ...ATTRIBUTES, telegramChatType: "supergroup" }],
    ["a channel", { ...ATTRIBUTES, telegramChatType: "channel" }],
    ["no person to answer", { telegramChatId: "101", telegramChatType: "private" }],
    ["an owner placeholder", { ...ATTRIBUTES, telegramUserId: "owner-private" }],
    ["another chat", { ...ATTRIBUTES, telegramChatId: "202" }],
  ])("offers no buttons in %s", (_case, attributes) => {
    expect(turnReplyButtons({ ...TURN, attributes })).toBeNull();
    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_TARGET_INVALID"]);
  });

  it("sends the last message without buttons when they cannot be recorded", async () => {
    repository.stageForTurn.mockRejectedValue(new Error("database busy"));
    const post = vi.fn().mockResolvedValue(SENT);

    await turnReplyButtons(TURN)!.sendLast(CHUNK, post);

    expect(post.mock.calls).toEqual([["Оформляем?"]]);
    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_STAGING_FAILED"]);
  });

  it("sends the message again without buttons when Telegram refuses it, and never activates them", async () => {
    repository.stageForTurn.mockResolvedValue(SET);
    const attachment = turnReplyButtons(TURN)!;
    const post = vi.fn().mockRejectedValueOnce(REFUSAL).mockResolvedValueOnce(SENT);

    await expect(attachment.sendLast(CHUNK, post)).resolves.toBe(SENT);
    await attachment.afterDelivery([SENT]);

    expect(post.mock.calls).toEqual([[`Оформляем?\n\n${MARKUP}`], ["Оформляем?"]]);
    expect(repository.discard).toHaveBeenCalledWith("set-1");
    expect(repository.activateForTurn).not.toHaveBeenCalled();
    const logged = vi.mocked(console.error).mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(logged).toEqual([{ agentTurnId: "turn-1", code: "AGENT_REPLY_BUTTONS_REJECTED" }]);
  });

  it("records the words the message went out with when Telegram refused its file (#476)", async () => {
    repository.stageForTurn.mockResolvedValue(SET);
    const attachment = turnReplyButtons(TURN)!;
    const photo = { bytes: new Uint8Array([1]), fileName: "обложка.jpg", id: "f0", kind: "photo" as const, mediaType: "image/jpeg", sha256: "s0" };
    const delivered = { ...SENT, refusedFiles: [photo] };

    await expect(attachment.sendLast({ format: "rich", text: "Рецепт\n\n![](tg://photo?id=f0 \"Обложка\")" }, vi.fn().mockResolvedValue(delivered)))
      .resolves.toBe(delivered);
    await attachment.afterDelivery([delivered]);

    expect(repository.replaceMessageText).toHaveBeenCalledWith(
      "set-1",
      "Рецепт\n\n⚠️ Не удалось приложить «обложка.jpg»: Telegram не принял файл (AGENT_ANSWER_FILE_REFUSED)",
    );
    // The set holds the delivered words before its buttons are offered.
    expect(repository.replaceMessageText.mock.invocationCallOrder[0]!)
      .toBeLessThan(repository.activateForTurn.mock.invocationCallOrder[0]!);
    expect(repository.activateForTurn).toHaveBeenCalledWith("turn-1", "601", []);
  });

  it("records exactly the words the delivered message carries above its buttons (#476)", async () => {
    // The transport replaces the files in the text with its buttons' markup; the set computes the
    // same replacement on the text alone. The two must never drift apart.
    const { withRefusedFiles } = await import("../answer-files/answer-file-delivery.js");
    const photo = { bytes: new Uint8Array([1]), fileName: "обложка.jpg", id: "f0", kind: "photo" as const, mediaType: "image/jpeg", sha256: "s0" };
    const text = "Рецепт\n\n![](tg://photo?id=f0 \"Обложка\")\n\n```\n![](tg://photo?id=f0)\n```";

    expect(withRefusedFiles(`${text}\n\n${MARKUP}`, [photo])).toBe(`${withRefusedFiles(text, [photo])}\n\n${MARKUP}`);
  });

  it("keeps a delivered answer delivered when its words cannot be recorded", async () => {
    repository.stageForTurn.mockResolvedValue(SET);
    repository.replaceMessageText.mockRejectedValue(new Error("database busy"));
    const photo = { bytes: new Uint8Array([1]), fileName: "обложка.jpg", id: "f0", kind: "photo" as const, mediaType: "image/jpeg", sha256: "s0" };
    const delivered = { ...SENT, refusedFiles: [photo] };

    await expect(turnReplyButtons(TURN)!.sendLast(CHUNK, vi.fn().mockResolvedValue(delivered))).resolves.toBe(delivered);
    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_TEXT_UPDATE_FAILED"]);
  });

  it("still sends the message without buttons when discarding them fails", async () => {
    repository.stageForTurn.mockResolvedValue(SET);
    repository.discard.mockRejectedValue(new Error("database busy"));
    const attachment = turnReplyButtons(TURN)!;
    const post = vi.fn().mockRejectedValueOnce(REFUSAL).mockResolvedValueOnce(SENT);

    await expect(attachment.sendLast(CHUNK, post)).resolves.toBe(SENT);
    await attachment.afterDelivery([SENT]);

    expect(repository.activateForTurn).not.toHaveBeenCalled();
    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_REJECTED", "AGENT_REPLY_BUTTONS_DISCARD_FAILED"]);
  });

  it("does not send again after any other failure, whose outcome may be a delivered message", async () => {
    repository.stageForTurn.mockResolvedValue(SET);
    const ambiguous = new AppError("AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_AMBIGUOUS", "Telegram не подтвердил сообщение");
    const limited = new AppError("AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED", "Telegram не принял форматированный ответ", {
      details: { providerStatus: 429 },
    });

    for (const failure of [ambiguous, limited]) {
      const post = vi.fn().mockRejectedValue(failure);
      await expect(turnReplyButtons(TURN)!.sendLast(CHUNK, post)).rejects.toBe(failure);
      expect(post).toHaveBeenCalledTimes(1);
    }
    expect(repository.discard).not.toHaveBeenCalled();
  });

  it("offers buttons in a family group to the member the turn answers", () => {
    const attributes = { ...ATTRIBUTES, groupType: "family_private", telegramChatId: "-100777", telegramChatType: "supergroup" };

    expect(turnReplyButtons({ ...TURN, attributes, telegramChatId: "-100777" })).not.toBeNull();
  });

  it("sends a last message without buttons when they would not fit in it", async () => {
    const post = vi.fn().mockResolvedValue(SENT);
    const text = "я".repeat(32_700);

    await turnReplyButtons(TURN)!.sendLast({ format: "rich", text }, post);

    expect(post.mock.calls).toEqual([[text]]);
    expect(repository.stageForTurn).not.toHaveBeenCalled();
    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_TOO_LARGE"]);
  });

  it("keeps a delivered answer delivered when activation fails", async () => {
    repository.stageForTurn.mockResolvedValue(SET);
    repository.activateForTurn.mockRejectedValue(new Error("database busy"));
    const attachment = turnReplyButtons(TURN)!;
    await attachment.sendLast(CHUNK, vi.fn().mockResolvedValue(SENT));

    await expect(attachment.afterDelivery([{ messageId: "600" }])).resolves.toBeUndefined();
    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_ACTIVATION_FAILED"]);
  });

  it("sends link and copy buttons without a set in any chat, an external group included", async () => {
    const attachment = turnReplyButtons({ ...TURN, attributes: EXTERNAL, found: { error: null, rows: [[LINK, COPY]] }, telegramChatId: "-100555" })!;
    const post = vi.fn().mockResolvedValue(SENT);

    await attachment.sendLast(CHUNK, post);
    await attachment.afterDelivery([SENT]);

    expect(post.mock.calls).toEqual([[`Оформляем?\n\n${UTILITY_MARKUP}`]]);
    expect(repository.stageForTurn).not.toHaveBeenCalled();
    expect(repository.activateForTurn).not.toHaveBeenCalled();
    expect(loggedCodes()).toEqual([]);
  });

  it("keeps the link and copy buttons of a set whose answers cannot go out in this chat", async () => {
    const rows = [[{ text: "Да" }, LINK], [COPY]];
    const attachment = turnReplyButtons({ ...TURN, attributes: EXTERNAL, found: { error: null, rows }, telegramChatId: "-100555" })!;
    const post = vi.fn().mockResolvedValue(SENT);

    await attachment.sendLast(CHUNK, post);

    expect(post.mock.calls).toEqual([[
      "Оформляем?\n\n<tg-button-row><tg-button type=\"url\" url=\"https://example.com/menu\">🌐 Меню</tg-button></tg-button-row>\n" +
      "<tg-button-row><tg-button type=\"copy_text\" text=\"SUMMER25\">📋 Промокод</tg-button></tg-button-row>",
    ]]);
    expect(repository.stageForTurn).not.toHaveBeenCalled();
    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_TARGET_INVALID"]);
  });

  it("sends the message again without its link buttons when Telegram refuses it", async () => {
    const attachment = turnReplyButtons({ ...TURN, found: { error: null, rows: [[LINK]] } })!;
    const post = vi.fn().mockRejectedValueOnce(REFUSAL).mockResolvedValueOnce(SENT);

    await expect(attachment.sendLast(CHUNK, post)).resolves.toBe(SENT);

    expect(post.mock.calls[1]).toEqual(["Оформляем?"]);
    expect(repository.discard).not.toHaveBeenCalled();
    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_REJECTED"]);
  });

  it("records answers with their link buttons in one set and numbers every button", async () => {
    const rows = [[{ color: "green" as const, text: "✅ Да" }, LINK]];
    repository.stageForTurn.mockResolvedValue({ ...SET, buttons: rows });
    const post = vi.fn().mockResolvedValue(SENT);

    await turnReplyButtons({ ...TURN, found: { error: null, rows } })!.sendLast(CHUNK, post);

    expect(repository.stageForTurn).toHaveBeenCalledWith(expect.objectContaining({ buttons: rows }));
    expect(post.mock.calls).toEqual([[
      `Оформляем?\n\n<tg-button-row><tg-button type="callback_data" data="rb:${TOKEN}:0" style="success">✅ Да</tg-button>` +
      "<tg-button type=\"url\" url=\"https://example.com/menu\">🌐 Меню</tg-button></tg-button-row>",
    ]]);
  });

  it("reports buttons an interim note carried", () => {
    reportUndeliveredReplyButtons({ error: null, rows: ROWS }, { agentTurnId: "turn-1" });
    reportUndeliveredReplyButtons(undefined, { agentTurnId: "turn-1" });

    expect(loggedCodes()).toEqual(["AGENT_REPLY_BUTTONS_OUTSIDE_ANSWER"]);
  });
});

describe("reply buttons on a reminder", () => {
  const MESSAGE = "**⏰ Напоминание:**\n\nОплатить интернет до 20:00";
  const REMINDER = {
    addresseeTelegramUserId: "101", buttons: ROWS, messageText: MESSAGE, reminderId: "reminder-1",
    scope: "personal" as const, telegramChatId: "101", telegramChatType: "private",
  };

  beforeEach(() => {
    for (const fn of Object.values(repository)) fn.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("stages the reminder's message and returns it as a rich message with its buttons", async () => {
    repository.stageForReminder.mockResolvedValue(SET);

    const buttons = await reminderReplyButtons(REMINDER);

    expect(repository.stageForReminder).toHaveBeenCalledWith({
      addresseeTelegramUserId: "101",
      buttons: ROWS,
      messageText: MESSAGE,
      reminderId: "reminder-1",
      telegramChatId: "101",
      telegramChatType: "private",
      token: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/u),
    });
    expect(buttons?.markdown).toBe(`${MESSAGE}\n\n${MARKUP}`);
  });

  it("keeps the files of the message its buttons went out under", async () => {
    repository.stageForReminder.mockResolvedValue(SET);
    const media = [{ fileId: "photo-file", id: "f0", kind: "photo" as const }];

    await (await reminderReplyButtons(REMINDER))!.activate("601", media);

    expect(repository.activate).toHaveBeenCalledWith(SET.id, "601", media);
  });

  it.each([
    ["no buttons", { buttons: null }],
    ["a group-chat reminder", { scope: "group" as const }],
    ["no known addressee", { addresseeTelegramUserId: null }],
    ["an unknown chat type", { telegramChatType: null }],
  ])("delivers without buttons for %s", async (_case, overrides) => {
    await expect(reminderReplyButtons({ ...REMINDER, ...overrides })).resolves.toBeNull();
    expect(repository.stageForReminder).not.toHaveBeenCalled();
  });

  it.each([
    ["a group-chat reminder", { scope: "group" as const }],
    ["no known addressee", { addresseeTelegramUserId: null }],
  ])("keeps only the link and copy buttons of %s, without a set", async (_case, overrides) => {
    const buttons = await reminderReplyButtons({ ...REMINDER, ...overrides, buttons: [[{ text: "✅ Оплатил" }, LINK, COPY]] });

    expect(buttons?.markdown).toBe(`${MESSAGE}\n\n${UTILITY_MARKUP}`);
    await buttons!.activate("601", []);
    await buttons!.discard();
    expect(repository.stageForReminder).not.toHaveBeenCalled();
    expect(repository.activate).not.toHaveBeenCalled();
    expect(repository.discard).not.toHaveBeenCalled();
  });

  it("delivers without buttons when they cannot be staged", async () => {
    repository.stageForReminder.mockRejectedValue(new Error("database busy"));

    await expect(reminderReplyButtons(REMINDER)).resolves.toBeNull();
  });
});
