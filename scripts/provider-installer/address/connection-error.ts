/**
 * Why a network connection did not come up, from the error Node reports.
 *
 * Exports:
 * - `ConnectionTrouble`: the kinds that need different advice.
 * - `connectionErrorCodes`: every technical code of an error, for the log and for classification.
 * - `classifyConnection`: the trouble behind an error or behind already collected codes.
 *
 * `fetch` answers "fetch failed" and hides the reason in the causes, and behind several addresses of
 * one host in an aggregate, so the whole tree is searched.
 */
export type ConnectionTrouble =
  | "certificate"
  | "dns"
  | "handshake"
  | "no-route"
  | "other"
  | "refused"
  | "reset"
  | "timeout";

/** In the order of precedence: an aggregate may hold several codes, the first match explains most. */
const TROUBLE_CODES: readonly (readonly [ConnectionTrouble, readonly string[]])[] = [
  ["certificate", [
    "CERT_HAS_EXPIRED",
    "CERT_NOT_YET_VALID",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_GET_ISSUER_CERT",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  ]],
  ["dns", ["EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "ENOTFOUND"]],
  ["refused", ["ECONNREFUSED"]],
  ["timeout", ["ETIMEDOUT", "TimeoutError", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"]],
  ["reset", ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]],
  // Last among the network ones: next to it an aggregate holds the answer of the address that has a route.
  ["no-route", ["EADDRNOTAVAIL", "EHOSTUNREACH", "ENETUNREACH"]],
];

export function connectionErrorCodes(error: unknown, visited: Set<unknown> = new Set()): string[] {
  if (!(error instanceof Error) || visited.has(error)) return [];
  visited.add(error);
  const own = "code" in error && typeof error.code === "string" ? error.code : error.name;
  const nested = error instanceof AggregateError ? (error.errors as unknown[]) : [];
  return [own, ...[error.cause, ...nested].flatMap((inner) => connectionErrorCodes(inner, visited))];
}

export function classifyConnection(failure: unknown): ConnectionTrouble {
  const codes = typeof failure === "string" ? [failure] : connectionErrorCodes(failure);
  const known = TROUBLE_CODES.find(([, group]) => codes.some((code) => group.includes(code)));
  if (known !== undefined) return known[0];
  return codes.some((code) => code === "EPROTO" || code.startsWith("ERR_SSL_")) ? "handshake" : "other";
}
