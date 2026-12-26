/**
 * Installer Telegram identity tests.
 *
 * Constructs covered:
 * - `extractTelegramToken`: the token inside whatever was pasted, never a guess between two.
 * - `validateTelegramBot`: a wrong token, a refused token and a silent Telegram are different answers.
 * - `createTelegramTokenCheck`: only a wrong token asks the person to type again.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import type { GetTelegramMe } from "./contracts.js";
import { InstallerError } from "./errors.js";
import { createTelegramTokenCheck, extractTelegramToken, validateTelegramBot } from "./telegram.js";

// Assembled here, because secret scanners take a whole one in the source for a leaked token.
const TOKEN = `1234567890:${"aB3_-".repeat(7)}`;
const OTHER_TOKEN = `9876543210:${"xY7-_".repeat(7)}`;

const accepting = (overrides: Record<string, unknown> = {}): GetTelegramMe => async () => ({
  ok: true,
  result: { id: 1234567890, is_bot: true, username: "Osinara_Test_Bot", ...overrides },
});
const refusing: GetTelegramMe = async () => ({ description: "Unauthorized", ok: false });
const silent: GetTelegramMe = async () => {
  throw new InstallerError("OSINARA_INSTALL_TELEGRAM_REQUEST_FAILED", "Не удалось связаться с Telegram");
};

describe("extractTelegramToken", () => {
  it.each([
    TOKEN,
    `  ${TOKEN}\n`,
    `Done! Congratulations on your new bot. Use this token to access the HTTP API:\n${TOKEN}\nKeep your token secure.`,
    `«${TOKEN}»`,
    `https://api.telegram.org/bot${TOKEN}/getMe`,
    `${TOKEN} ${TOKEN}`,
  ])("finds the token in %j", (input) => {
    expect(extractTelegramToken(input)).toBe(TOKEN);
  });

  it.each(["", "не токен", "1234567890:AAEhBOweik6", TOKEN.slice(4, 6), `${TOKEN} ${OTHER_TOKEN}`, TOKEN.replace(":", " ")])(
    "finds none in %j",
    (input) => expect(extractTelegramToken(input)).toBeNull(),
  );

  it("finds any token between any words", () => {
    const token = fc.tuple(
      fc.integer({ max: 9_999_999_999, min: 10_000_000 }),
      fc.stringMatching(/^[A-Za-z0-9_-]{35}$/u),
    ).map(([id, secret]) => `${id}:${secret}`);
    const words = fc.stringMatching(/^[a-zа-я .,!?\n]{0,30}$/u);
    fc.assert(fc.property(token, words, words, (value, before, after) => {
      expect(extractTelegramToken(`${before} ${value} ${after}`)).toBe(value);
    }));
  });
});

describe("validateTelegramBot", () => {
  it("returns the bare token and the name only Telegram can tell", async () => {
    await expect(validateTelegramBot(`Use this token: ${TOKEN}`, accepting())).resolves.toEqual({
      id: 1234567890,
      token: TOKEN,
      username: "Osinara_Test_Bot",
    });
  });

  it("does not contact Telegram about something that is not a token", async () => {
    const getMe = vi.fn<GetTelegramMe>();
    await expect(validateTelegramBot("not-a-token", getMe)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_TELEGRAM_TOKEN_INVALID",
    });
    expect(getMe).not.toHaveBeenCalled();
  });

  it("tells a refused token from a Telegram that cannot be reached", async () => {
    await expect(validateTelegramBot(TOKEN, refusing)).rejects.toMatchObject({
      cause: { message: expect.stringContaining("Unauthorized") },
      code: "OSINARA_INSTALL_TELEGRAM_TOKEN_REJECTED",
    });
    await expect(validateTelegramBot(TOKEN, silent)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_TELEGRAM_REQUEST_FAILED",
    });
  });

  it.each([{ id: 654321 }, { is_bot: false }, { username: undefined }, { username: "a b" }])(
    "does not trust an identity that does not fit the token: %j",
    async (overrides) => {
      await expect(validateTelegramBot(TOKEN, accepting(overrides)))
        .rejects.toMatchObject({ code: "OSINARA_INSTALL_TELEGRAM_IDENTITY_INVALID" });
    },
  );
});

describe("createTelegramTokenCheck", () => {
  it("asks again only for a wrong token, and leaves other troubles to the step after the question", async () => {
    await expect(createTelegramTokenCheck(accepting())(TOKEN)).resolves.toBeNull();
    await expect(createTelegramTokenCheck(refusing)(TOKEN)).resolves.toMatch(/BotFather/u);
    await expect(createTelegramTokenCheck(accepting())("текст")).resolves.toMatch(/BotFather/u);
    await expect(createTelegramTokenCheck(silent)(TOKEN)).resolves.toBeNull();
  });
});
