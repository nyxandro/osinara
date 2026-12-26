/**
 * Why a model provider did not do what was asked, in one vocabulary for the catalog, the key check and
 * the model check.
 *
 * Exports:
 * - `FailureSource`, `PROVIDER_NAMES`: services this boundary talks to and their readable names.
 * - `ProviderFailureReason`, `PROVIDER_FAILURE_CODES`: distinct reasons and their stable codes.
 * - `providerFailure`: the `AppError` for a reason.
 * - `failureReasonFromResponse`: reason behind an HTTP status and an error body.
 *
 * Key construct:
 * - The provider's own words go to `details` for the log. They reach the person only when they are in
 *   Russian: NeuralDeep explains its limits that way, everyone else answers in technical English.
 */
import { AppError } from "../app-error.js";
import type { ProviderId } from "./provider-catalog-types.js";

export type FailureSource = ProviderId | "groq" | "models-dev";

export const PROVIDER_NAMES: Readonly<Record<FailureSource, string>> = {
  deepseek: "DeepSeek",
  groq: "Groq",
  minimax: "MiniMax",
  "models-dev": "models.dev",
  neuraldeep: "NeuralDeep",
  "opencode-go": "OpenCode Go",
  openrouter: "OpenRouter",
};

export type ProviderFailureReason =
  | "access-denied"
  | "answer-unreadable"
  | "busy"
  | "key-rejected"
  | "model-not-found"
  | "network"
  | "no-money"
  | "request-rejected"
  | "timeout"
  | "unavailable";

export const PROVIDER_FAILURE_CODES = {
  "access-denied": "AGENT_PROVIDER_ACCESS_DENIED",
  "answer-unreadable": "AGENT_PROVIDER_ANSWER_UNREADABLE",
  busy: "AGENT_PROVIDER_BUSY",
  "key-rejected": "AGENT_PROVIDER_KEY_REJECTED",
  "model-not-found": "AGENT_PROVIDER_MODEL_NOT_FOUND",
  network: "AGENT_PROVIDER_NETWORK_FAILED",
  "no-money": "AGENT_PROVIDER_NO_MONEY",
  "request-rejected": "AGENT_PROVIDER_REQUEST_REJECTED",
  timeout: "AGENT_PROVIDER_TIMEOUT",
  unavailable: "AGENT_PROVIDER_UNAVAILABLE",
} as const satisfies Record<ProviderFailureReason, string>;

const EXPLANATIONS: Readonly<Record<ProviderFailureReason, (name: string) => string>> = {
  "access-denied": (name) => `${name} принял ключ, но не разрешил этот запрос`,
  "answer-unreadable": (name) => `${name} прислал ответ, который не удалось прочитать`,
  busy: (name) => `${name} временно не принимает запросы с этим ключом: их слишком много или закончился лимит`,
  "key-rejected": (name) => `${name} не принял ключ: он неверный, отозван или скопирован не полностью`,
  "model-not-found": (name) => `${name} сообщил, что эта модель недоступна`,
  network: (name) => `Сервер не смог соединиться с ${name}`,
  "no-money": (name) => `На счёте ${name} не хватает денег`,
  "request-rejected": (name) => `${name} отклонил запрос`,
  timeout: (name) => `${name} не ответил за отведённое время`,
  unavailable: (name) => `Сервис ${name} сейчас не работает или перегружен`,
};

const PROVIDER_TEXT_LOG_CHARACTERS = 500;
const PROVIDER_TEXT_SHOWN_CHARACTERS = 300;

/** MiniMax reports the real reason as a number in parentheses at the end of its message. */
const MINIMAX_CODE_PATTERN = /\((\d{4})\)/u;
// https://platform.minimax.io/docs/api-reference/errorcode.md (read 2026-12-24).
const MINIMAX_REASONS: Readonly<Record<string, ProviderFailureReason>> = {
  1002: "busy",
  1004: "key-rejected",
  1008: "no-money",
  1039: "busy",
  1041: "busy",
  2022: "model-not-found",
  2045: "busy",
  2046: "busy",
  2047: "busy",
  2049: "key-rejected",
  2053: "no-money",
  2056: "busy",
  2057: "access-denied",
  2061: "access-denied",
  2062: "busy",
  2064: "unavailable",
  2067: "busy",
  2068: "access-denied",
  2069: "model-not-found",
};

export interface ProviderFailureContext {
  readonly cause?: unknown;
  readonly providerText?: string;
  readonly statusCode?: number;
}

export function providerFailure(
  reason: ProviderFailureReason,
  source: FailureSource,
  context: ProviderFailureContext = {},
): AppError {
  const { providerText, statusCode } = context;
  const quoted = providerText === undefined ? null : russianProviderText(providerText);
  return new AppError(
    PROVIDER_FAILURE_CODES[reason],
    `${EXPLANATIONS[reason](PROVIDER_NAMES[source])}${quoted === null ? "" : `. Ответ сервиса: «${quoted}»`}`,
    {
      cause: context.cause,
      details: {
        source,
        ...(statusCode === undefined ? {} : { statusCode }),
        ...(providerText === undefined ? {} : { providerText: providerText.slice(0, PROVIDER_TEXT_LOG_CHARACTERS) }),
      },
    },
  );
}

/** Control characters are removed: the text goes to a terminal, where they are commands. */
function russianProviderText(text: string): string | null {
  const clean = text.replace(/\p{Cc}+/gu, " ").trim();
  if (!/\p{Script=Cyrillic}/u.test(clean)) return null;
  // Cut by characters, not by code units, so an emoji is never split in half.
  const characters = [...clean];
  return characters.length <= PROVIDER_TEXT_SHOWN_CHARACTERS
    ? clean
    : `${characters.slice(0, PROVIDER_TEXT_SHOWN_CHARACTERS).join("")}…`;
}

export interface ProviderResponseFailure {
  readonly providerText: string | undefined;
  readonly reason: ProviderFailureReason;
}

/** Works for any status: OpenRouter also reports a refusal inside a 200 body. */
export function failureReasonFromResponse(
  source: FailureSource,
  statusCode: number,
  body: string,
): ProviderResponseFailure {
  const { code, text } = readErrorBody(body);
  const miniMaxCode = source === "minimax" ? MINIMAX_CODE_PATTERN.exec(text ?? "")?.[1] : undefined;
  const miniMaxReason = miniMaxCode === undefined ? undefined : MINIMAX_REASONS[miniMaxCode];
  return {
    providerText: text,
    reason: miniMaxReason ?? reasonFromStatus(statusCode >= 400 ? statusCode : code),
  };
}

function reasonFromStatus(status: number | undefined): ProviderFailureReason {
  if (status === undefined) return "answer-unreadable";
  if (status === 401) return "key-rejected";
  if (status === 402) return "no-money";
  if (status === 403 || status === 451) return "access-denied";
  if (status === 404) return "model-not-found";
  // 498 is Groq's own status for exhausted capacity.
  if (status === 429 || status === 498) return "busy";
  if (status === 408 || status >= 500) return "unavailable";
  return "request-rejected";
}

/** Providers disagree on the envelope: `{error:{message,code}}`, `{error:"…"}` and `{detail:"…"}`. */
function readErrorBody(body: string): { readonly code: number | undefined; readonly text: string | undefined } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch {
    // A proxy or a firewall answers with a page instead of JSON; its first words are enough for the log.
    return { code: undefined, text: body.trim() === "" ? undefined : body.trim() };
  }
  if (!isRecord(decoded)) return { code: undefined, text: undefined };
  const error = decoded.error;
  if (isRecord(error)) {
    const code = Number(error.code);
    return {
      code: Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined,
      text: typeof error.message === "string" ? error.message : undefined,
    };
  }
  const text = [error, decoded.detail, decoded.message].find((value) => typeof value === "string");
  return { code: undefined, text: text as string | undefined };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
