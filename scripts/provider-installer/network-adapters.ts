/**
 * Concrete installer network adapters.
 *
 * Exports:
 * - `createPublicIpv4Sources`: independent bounded HTTPS public IPv4 observers.
 * - `TelegramTransport` / `defaultTelegramTransport` / `callTelegram`: one bounded Bot API call.
 * - `TelegramRefusal`: Telegram understood the call and said no, unlike a network trouble.
 * - `createTelegramGetMe`: the bot behind a token; a refused token is an answer, not an exception.
 */
import type { GetTelegramMe, PublicIpv4Source, TelegramGetMeSuccess } from "./contracts.js";
import { InstallerError } from "./errors.js";

const NETWORK_TIMEOUT_MILLISECONDS = 10_000;
const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
const TOKEN_REFUSED_STATUSES: readonly number[] = [401, 404];
const PUBLIC_IPV4_ENDPOINTS = [
  { id: "ipify", url: "https://api.ipify.org" },
  { id: "aws-checkip", url: "https://checkip.amazonaws.com" },
  { id: "icanhazip", url: "https://ipv4.icanhazip.com" },
] as const;

async function requireSuccessfulText(
  fetchImplementation: typeof fetch,
  id: string,
  url: string,
): Promise<string> {
  const response = await fetchImplementation(url, {
    headers: { Accept: "text/plain" },
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MILLISECONDS),
  });
  if (!response.ok) {
    throw new InstallerError(
      "OSINARA_INSTALL_PUBLIC_IP_SOURCE_FAILED",
      `Сайт ${id}, который показывает адрес сервера, ответил ошибкой ${response.status}`,
    );
  }
  return response.text();
}

export function createPublicIpv4Sources(
  fetchImplementation: typeof fetch = fetch,
): readonly PublicIpv4Source[] {
  // Distinct operators reduce the chance that one service failure or stale answer decides installation.
  return PUBLIC_IPV4_ENDPOINTS.map(({ id, url }) => ({
    id,
    observe: () => requireSuccessfulText(fetchImplementation, id, url),
  }));
}

export interface TelegramTransport {
  readonly fetch: typeof globalThis.fetch;
  readonly timeoutMs: number;
}

export function defaultTelegramTransport(): TelegramTransport {
  return { fetch: globalThis.fetch, timeoutMs: NETWORK_TIMEOUT_MILLISECONDS };
}

export class TelegramRefusal extends Error {
  public readonly description: string;
  public readonly retryAfterSeconds: number | undefined;
  public readonly status: number;

  public constructor(method: string, status: number, description: string, retryAfterSeconds?: number) {
    super(`Telegram ${method}: HTTP ${status}: ${description}`);
    this.name = "TelegramRefusal";
    this.description = description;
    this.retryAfterSeconds = retryAfterSeconds;
    this.status = status;
  }

  public get rejectsToken(): boolean {
    return TOKEN_REFUSED_STATUSES.includes(this.status);
  }
}

function fields(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function unreachable(cause: unknown): InstallerError {
  return new InstallerError(
    "OSINARA_INSTALL_TELEGRAM_REQUEST_FAILED",
    "Не удалось связаться с Telegram: он не ответил или ответил непонятно",
    {
      cause,
      hint: "Подождите минуту и попробуйте ещё раз. Если повторяется, проверьте, открывается ли с сервера api.telegram.org: в некоторых странах и у некоторых хостеров он закрыт",
    },
  );
}

/** Resolves to `result` of a successful call. Rejects with `TelegramRefusal` or a network `InstallerError`. */
export async function callTelegram(
  transport: TelegramTransport,
  token: string,
  method: string,
  body?: FormData | Readonly<Record<string, unknown>>,
): Promise<unknown> {
  let status: number;
  let answer: Readonly<Record<string, unknown>>;
  try {
    const response = await transport.fetch(`${TELEGRAM_API_ORIGIN}/bot${token}/${method}`, {
      ...(body === undefined
        ? { method: "GET" }
        : body instanceof FormData
          ? { body, method: "POST" }
          : { body: JSON.stringify(body), headers: { "content-type": "application/json" }, method: "POST" }),
      signal: AbortSignal.timeout(transport.timeoutMs),
    });
    status = response.status;
    const text = await response.text();
    try {
      answer = fields(JSON.parse(text));
    } catch (error) {
      throw new Error(`Telegram ${method}: HTTP ${status} without a JSON body`, { cause: error });
    }
  } catch (error) {
    throw unreachable(error);
  }
  if (answer.ok === true) return answer.result;
  if (answer.ok !== false) throw unreachable(new Error(`Telegram ${method}: HTTP ${status} with an unknown body`));
  const { retry_after: retryAfter } = fields(answer.parameters);
  throw new TelegramRefusal(
    method,
    typeof answer.error_code === "number" ? answer.error_code : status,
    typeof answer.description === "string" ? answer.description : "no description",
    typeof retryAfter === "number" ? retryAfter : undefined,
  );
}

function isTelegramIdentity(value: unknown): value is TelegramGetMeSuccess["result"] {
  const { id, is_bot: isBot, username } = fields(value);
  return typeof id === "number"
    && typeof isBot === "boolean"
    && (username === undefined || typeof username === "string");
}

export function createTelegramGetMe(
  fetchImplementation: typeof fetch = fetch,
): GetTelegramMe {
  const transport = { fetch: fetchImplementation, timeoutMs: NETWORK_TIMEOUT_MILLISECONDS };
  return async (token) => {
    let result: unknown;
    try {
      result = await callTelegram(transport, token, "getMe");
    } catch (error) {
      if (!(error instanceof TelegramRefusal)) throw error;
      if (error.rejectsToken) return { description: error.description, ok: false };
      // Any other refusal says nothing about the token: a flood limit or trouble on Telegram's side.
      throw unreachable(error);
    }
    if (!isTelegramIdentity(result)) throw unreachable(new Error("Telegram getMe: unexpected result"));
    return { ok: true, result };
  };
}
