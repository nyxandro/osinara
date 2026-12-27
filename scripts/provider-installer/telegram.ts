/**
 * The bot token as a person gives it, checked against Telegram.
 *
 * Exports:
 * - `extractTelegramToken`: the token out of a pasted BotFather message, or null.
 * - `validateTelegramBot`: the token and the bot's trusted identity from getMe.
 * - `createTelegramTokenCheck`: `validate` for the question about the token.
 */
import type { GetTelegramMe } from "./contracts.js";
import { describeError, InstallerError, isInstallerError } from "./errors.js";

/** Bot id and a 35-character secret; the length is not promised by Telegram, so it has some slack. */
const TOKEN_PATTERN = /(?<!\d)[1-9]\d{5,15}:[A-Za-z0-9_-]{30,64}(?![A-Za-z0-9_-])/gu;
const TELEGRAM_USERNAME_PATTERN = /^[A-Za-z0-9_]{5,32}$/u;
const REJECTED_CODE = "OSINARA_INSTALL_TELEGRAM_TOKEN_REJECTED";
const INVALID_CODE = "OSINARA_INSTALL_TELEGRAM_TOKEN_INVALID";

export interface TelegramBot {
  readonly id: number;
  /** The token alone, without the text it was pasted with. */
  readonly token: string;
  readonly username: string;
}

/** Null also when the text holds two different tokens: choosing one would be a guess. */
export function extractTelegramToken(input: string): string | null {
  const [token, ...others] = new Set(input.match(TOKEN_PATTERN) ?? []);
  return token === undefined || others.length > 0 ? null : token;
}

export async function validateTelegramBot(input: string, getMe: GetTelegramMe): Promise<TelegramBot> {
  const token = extractTelegramToken(input);
  if (token === null) {
    throw new InstallerError(
      INVALID_CODE,
      "Это не похоже на токен бота",
      { hint: "Откройте @BotFather, отправьте ему /token, выберите бота и скопируйте строку вида 1234567890:AAE… целиком" },
    );
  }

  const response = await getMe(token);
  if (!response.ok) {
    throw new InstallerError(
      REJECTED_CODE,
      "Telegram не принял этот токен: он скопирован не полностью или его уже заменили новым",
      {
        cause: new Error(`Telegram getMe: ${response.description ?? "no description"}`),
        hint: "Откройте @BotFather, отправьте ему /token, выберите бота и скопируйте токен ещё раз",
      },
    );
  }

  const { id, is_bot: isBot, username } = response.result;
  if (
    !Number.isSafeInteger(id)
    || id !== Number(token.slice(0, token.indexOf(":")))
    || !isBot
    || username === undefined
    || !TELEGRAM_USERNAME_PATTERN.test(username)
  ) {
    throw new InstallerError(
      "OSINARA_INSTALL_TELEGRAM_IDENTITY_INVALID",
      "Telegram ответил на этот токен данными не того бота",
      { hint: "Если между сервером и Telegram стоит прокси, отключите его для api.telegram.org и повторите" },
    );
  }
  return { id, token, username };
}

/**
 * Only a wrong token is a wrong answer. When Telegram could not be asked, the answer is accepted and the
 * same failure comes from `validateTelegramBot` right after the question, where trying again does not
 * require typing the token once more.
 */
export function createTelegramTokenCheck(getMe: GetTelegramMe): (value: string) => Promise<string | null> {
  return async (value) => {
    try {
      await validateTelegramBot(value, getMe);
      return null;
    } catch (error) {
      if (!isInstallerError(error) || (error.code !== REJECTED_CODE && error.code !== INVALID_CODE)) return null;
      const { explanations, hint } = describeError(error);
      return [...explanations, hint].join(". ");
    }
  };
}
