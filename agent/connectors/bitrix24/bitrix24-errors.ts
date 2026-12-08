/**
 * What a failed Bitrix24 call means for the connector (#597).
 *
 * Exports:
 * - `Bitrix24Call`: the call a failure belongs to: its method, whether repeating it is safe, its chat.
 * - `bitrixRefusal`: Bitrix's own error answer as the connector's code.
 * - `webhookInvalid`: the refusal of a webhook Bitrix does not take or that lacks the bot's right.
 * - `botNotInChat`: the refusal of a chat the bot is not a member of.
 * - `transportFailure`: a call that got no usable answer.
 * - `responseInvalid`: an answer without the fields the connector reads.
 * - `redactSecrets`: a text with every secret replaced.
 * - `withoutSecrets`: an error chain with the webhook address and the tokens cut out.
 *
 * Key constructs:
 * - A call that is not safe to repeat (a message, a file) and got no clear answer may have happened:
 *   it is "outcome unknown", never "unavailable", so nobody sends it twice.
 * - The webhook token lives in the address, and transport errors print addresses. The error kept as a
 *   cause is therefore a copy with every secret replaced; the original would carry the token into logs.
 */
import { AGENT_DISPLAY_NAME } from "../host/identity.js";
import { AppError } from "../host/tools.js";

export interface Bitrix24Call {
  readonly chat?: { readonly title: string };
  readonly method: string;
  /** Repeating it changes nothing (reading, or a registration Bitrix returns again by its code). */
  readonly safeToRepeat: boolean;
  /** Strings that must never leave the client: the webhook and bot tokens. */
  readonly secrets: readonly string[];
}

const RATE_LIMIT_ERRORS = new Set([
  "BITRIX_REST_V3_EXCEPTION_LIMITER_QUERYTIMELIMITEXCEPTION",
  "BITRIX_REST_V3_EXCEPTION_RATELIMITEXCEPTION",
  "OPERATION_TIME_LIMIT",
  "QUERY_LIMIT_EXCEEDED",
]);
// No such webhook, no rights for the method, or the method is not there without the imbot right.
const WEBHOOK_ERRORS = new Set(["ERROR_METHOD_NOT_FOUND", "INVALID_CREDENTIALS", "NO_AUTH_FOUND", "expired_token", "insufficient_scope"]);
const BOT_ERRORS = new Set(["BOT_NOT_FOUND", "BOT_OWNERSHIP_ERROR"]);
const PORTAL_ERRORS = new Set(["OVERLOAD_LIMIT", "PORTAL_DELETED"]);
const SERVER_ERRORS = new Set(["ERROR_UNEXPECTED_ANSWER", "INTERNAL_SERVER_ERROR"]);
// The system ACCESS_DENIED of a portal whose plan has no REST; a method's own ACCESS_DENIED is about its chat.
const REST_CLOSED = /REST is available only/iu;
const SERVER_STATUS = 500;
const SECRET_MARK = "[secret]";
const CAUSE_DEPTH = 5;

type Details = Readonly<Record<string, string | number>>;

function refusal(code: string, message: string, details: Details, expected = true): AppError {
  return new AppError(code, message, { details, isExpectedRefusal: expected });
}

function outcomeUnknown(call: Bitrix24Call, details: Details, cause?: Error): AppError {
  const message = call.chat === undefined
    ? "Не удалось узнать, выполнил ли Битрикс24 запрос. Проверьте подключение командой статуса, прежде чем повторять."
    : `Не удалось узнать, дошло ли до чата Битрикс24 «${call.chat.title}». Проверьте чат, прежде чем отправлять снова.`;
  return new AppError("AGENT_BITRIX24_OUTCOME_UNKNOWN", message, { cause, details });
}

function portalUnavailable(details: Details, cause?: Error): AppError {
  return new AppError("AGENT_BITRIX24_PORTAL_UNAVAILABLE", "Битрикс24 сейчас не отвечает. Попробуйте позже.", { cause, details });
}

/** No answer, or an answer that is not Bitrix's: the call may have run or not. */
function unclear(call: Bitrix24Call, details: Details, cause?: Error): AppError {
  return call.safeToRepeat ? portalUnavailable(details, cause) : outcomeUnknown(call, details, cause);
}

export function webhookInvalid(details: Details): AppError {
  return refusal(
    "AGENT_BITRIX24_WEBHOOK_INVALID",
    "Битрикс24 не принял вебхук. Проверьте, что он создан с правом imbot и не удалён, и пришлите новый.",
    details,
  );
}

export function botNotInChat(title: string, details: Details): AppError {
  return refusal(
    "AGENT_BITRIX24_BOT_NOT_IN_CHAT",
    `Бота «${AGENT_DISPLAY_NAME}» нет в чате Битрикс24 «${title}». Добавьте его в чат и повторите.`,
    details,
  );
}

export function bitrixRefusal(call: Bitrix24Call, status: number, error: string, description: string): AppError {
  const details = { bitrixError: error, method: call.method, status };
  if (RATE_LIMIT_ERRORS.has(error)) {
    return refusal("AGENT_BITRIX24_RATE_LIMITED", "Битрикс24 временно ограничил запросы бота — до 5 минут. Попробуйте позже.", details);
  }
  if (error === "ACCESS_DENIED" && REST_CLOSED.test(description)) {
    return refusal(
      "AGENT_BITRIX24_REST_UNAVAILABLE",
      "Битрикс24 сейчас не пускает приложения на этот портал — обычно это из-за тарифа. Обратитесь к администратору портала.",
      details,
    );
  }
  if (WEBHOOK_ERRORS.has(error)) return webhookInvalid(details);
  if (error === "BOT_CODE_ALREADY_TAKEN") {
    return refusal(
      "AGENT_BITRIX24_BOT_CODE_TAKEN",
      `На портале Битрикс24 уже есть бот «${AGENT_DISPLAY_NAME}», созданный другим вебхуком, — этот вебхук не может им управлять. `
        + "Пришлите прежний вебхук, если он ещё действует, или попросите администратора портала удалить старого бота и пришлите вебхук снова.",
      details,
    );
  }
  if (BOT_ERRORS.has(error)) {
    return refusal(
      "AGENT_BITRIX24_BOT_MISSING",
      `Бота «${AGENT_DISPLAY_NAME}» больше нет на портале Битрикс24. Подключить его заново может владелец, прислав вебхук в личный чат с ботом.`,
      details,
    );
  }
  if (error === "ACCESS_DENIED" && call.chat !== undefined) return botNotInChat(call.chat.title, details);
  if (error === "STORAGE_QUOTA_EXCEEDED") {
    return refusal(
      "AGENT_BITRIX24_STORAGE_FULL",
      "На Диске Битрикс24 закончилось место — файл не загружен. Обратитесь к администратору портала.",
      details,
    );
  }
  if (PORTAL_ERRORS.has(error)) return portalUnavailable(details);
  if (SERVER_ERRORS.has(error) || status >= SERVER_STATUS) return unclear(call, details);
  // The method's own refusal (no such chat, hidden history, ...): the caller decides what it means.
  return new AppError("AGENT_BITRIX24_CALL_FAILED", "Битрикс24 не выполнил запрос. Попробуйте позже.", { details });
}

export function transportFailure(call: Bitrix24Call, status: number | null, error: unknown): AppError {
  return unclear(call, { method: call.method, ...(status === null ? {} : { status }) }, withoutSecrets(error, call.secrets));
}

export function responseInvalid(call: Bitrix24Call): AppError {
  return call.safeToRepeat
    ? new AppError("AGENT_BITRIX24_RESPONSE_INVALID", "Битрикс24 ответил в неожиданном виде. Попробуйте позже.", {
        details: { method: call.method },
      })
    : outcomeUnknown(call, { answer: "invalid", method: call.method });
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  return secrets.reduce((result, secret) => (secret === "" ? result : result.replaceAll(secret, SECRET_MARK)), text);
}

export function withoutSecrets(error: unknown, secrets: readonly string[], depth = 0): Error {
  if (!(error instanceof Error)) return new Error(redactSecrets(String(error), secrets));
  const cause = error.cause !== undefined && depth < CAUSE_DEPTH ? withoutSecrets(error.cause, secrets, depth + 1) : undefined;
  const copy = new Error(redactSecrets(error.message, secrets), cause === undefined ? undefined : { cause });
  copy.name = error.name;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") Object.assign(copy, { code: redactSecrets(String(code), secrets) });
  // The original stack starts with the message, which may hold the address.
  copy.stack = redactSecrets(error.stack ?? `${copy.name}: ${copy.message}`, secrets);
  return copy;
}
