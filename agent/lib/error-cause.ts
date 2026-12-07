/**
 * What broke underneath a failed outbound call, for logs and for the decision to offer a resend.
 *
 * Exports:
 * - `errorCauseFields`, `ErrorCauseOptions`: the error's name and message and its deepest cause's code, name and
 *   message; a provider's own text left out, secrets cut out before a long message is shortened.
 * - `isTelegramTransportFailure`: whether a Telegram send failed in the network, not in an answer.
 *
 * Key construct:
 * - undici and the application wrap the socket error two or three levels down, under messages like
 *   "fetch failed"; the deepest cause with a string code names what really broke (`ECONNRESET`,
 *   `UND_ERR_CONNECT_TIMEOUT`). A DOMException carries a legacy numeric code, which names nothing.
 */

// Enough for "Cannot connect to API: …" or "Proxy response (502) !== 200 …"; the cap keeps a long
// low-level message from swamping the record.
const ERROR_MESSAGE_CHARACTERS = 200;
const ERROR_CAUSE_DEPTH = 5;
// AI SDK quotes the model's unparsable chunk in these messages: answer or reasoning text.
const MODEL_TEXT_ERRORS = new Set(["AI_TypeValidationError", "AI_JSONParseError"]);
// Socket and name-resolution codes Node raises when a connection cannot be opened or breaks.
const NETWORK_CODES = new Set([
  "EAI_AGAIN", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETDOWN", "ENETUNREACH",
  "ENOTFOUND", "EPIPE", "ETIMEDOUT",
]);
const UNDICI_CODE_PREFIX = "UND_ERR_";
const FETCH_FAILED_PATTERN = /(?:^|: )fetch failed$/u;

interface ErrorNode { name?: unknown; type?: unknown; message?: unknown; code?: unknown; statusCode?: unknown; cause?: unknown }

/**
 * Only text written by this code, undici or Node is logged. The provider's own text — an HTTP error
 * body (the error then has a status), an error part of a stream (a plain object), a chunk that did
 * not parse — may quote the request, the answer or the key it refused; its status, type and code
 * stay in the record instead.
 */
function errorMessageField(node: ErrorNode, redact: (text: string) => string): string | undefined {
  if (node.statusCode !== undefined || !(node instanceof Error) || MODEL_TEXT_ERRORS.has(node.name)) return undefined;
  return redact(node.message).slice(0, ERROR_MESSAGE_CHARACTERS);
}

export interface ErrorCauseOptions {
  /** Marks an error the provider itself reported: only its name, type and code are kept. */
  readonly providerText?: boolean;
  /**
   * Cuts secrets out of every recorded text. A message is cleaned before it is shortened, so a secret
   * the cut would split leaves no recognisable half in the record.
   */
  readonly redact?: (text: string) => string;
}

const UNCHANGED = (text: string): string => text;

export function errorCauseFields(error: unknown, options: ErrorCauseOptions = {}): Record<string, unknown> {
  if (typeof error !== "object" || error === null) return { errorName: typeof error };
  const providerText = options.providerText === true;
  const redact = options.redact ?? UNCHANGED;
  const top = error as ErrorNode;
  const fields: Record<string, unknown> = {
    errorName: redact(typeof top.name === "string" ? top.name : typeof top.type === "string" ? top.type : "object"),
  };
  const message = providerText ? undefined : errorMessageField(top, redact);
  if (message !== undefined) fields.errorMessage = message;
  if (typeof top.code === "string" || typeof top.code === "number") fields.errorCode = redact(String(top.code));
  let current: unknown = error;
  let deepest: ErrorNode | undefined;
  let deepestCoded: ErrorNode | undefined;
  for (let depth = 0; depth < ERROR_CAUSE_DEPTH && typeof current === "object" && current !== null; depth += 1) {
    const node = current as ErrorNode;
    if (fields.statusCode === undefined && typeof node.statusCode === "number") fields.statusCode = node.statusCode;
    if (node !== top) {
      deepest = node;
      if (typeof node.code === "string") deepestCoded = node;
    }
    current = node.cause;
  }
  // Code, name and message come from one error, so the record never pairs one cause's code with
  // another's text.
  const cause = deepestCoded ?? deepest;
  if (cause !== undefined) {
    if (typeof cause.code === "string") fields.causeCode = redact(cause.code);
    if (typeof cause.name === "string") fields.causeName = redact(cause.name);
    const causeMessage = providerText ? undefined : errorMessageField(cause, redact);
    if (causeMessage !== undefined) fields.causeMessage = causeMessage;
  }
  return fields;
}

function isNetworkNode(node: ErrorNode): boolean {
  if (node.name === "TimeoutError") return true;
  if (typeof node.code === "string" && (NETWORK_CODES.has(node.code) || node.code.startsWith(UNDICI_CODE_PREFIX))) return true;
  return node instanceof TypeError && typeof node.message === "string" && FETCH_FAILED_PATTERN.test(node.message);
}

/**
 * True when the request broke in the network — the connection failed, reset or timed out — so
 * Telegram may or may not have taken the message. An HTTP answer of any status is Telegram speaking,
 * and an error the code raised itself is a fault; neither is a network failure. A deliberate abort is
 * a cancellation, not a failure.
 */
export function isTelegramTransportFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < ERROR_CAUSE_DEPTH && typeof current === "object" && current !== null; depth += 1) {
    const node = current as ErrorNode;
    if (typeof node.statusCode === "number") return false;
    if (isNetworkNode(node)) return true;
    current = node.cause;
  }
  return false;
}
