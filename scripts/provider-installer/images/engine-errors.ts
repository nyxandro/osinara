/**
 * Failures of the Docker Engine, sorted by what can be done about them.
 *
 * Exports:
 * - `DockerEngineError`: technical error with its kind; never shown to a person as it is.
 * - `engineErrorFromMessage`: sorts the English text the Engine reports, in a body or inside a stream.
 *
 * The Engine wraps registry and disk failures into plain text: the same "no space left on device"
 * arrives as HTTP 500 before the first byte and as a stream message after it. The text is therefore
 * the only common ground, and the patterns below come from the Engine, containerd and Go sources.
 */
export type DockerEngineFailureKind =
  /** The registry answered and refused. */
  | "access-denied"
  /** The Engine failed for a reason we do not recognise. */
  | "engine-failure"
  /** The Engine itself does not answer or broke the connection to us. */
  | "engine-unavailable"
  /** The registry could not be reached or broke off. */
  | "network"
  | "no-space"
  | "not-found"
  | "rate-limit"
  /** Nothing arrived from the registry for too long. */
  | "stalled"
  /** Everything is downloaded, but unpacking showed no life for too long. */
  | "unpack-stalled";

const TRANSIENT_KINDS: ReadonlySet<DockerEngineFailureKind> = new Set([
  "engine-unavailable",
  "network",
  "rate-limit",
  "stalled",
]);
const MAX_MESSAGE_LENGTH = 2_000;

export class DockerEngineError extends Error {
  public readonly httpStatus: number | null;
  public readonly kind: DockerEngineFailureKind;
  /** How long the registry asked to wait, when it said so. */
  public readonly retryAfterMs: number | null;
  public readonly transient: boolean;

  public constructor(kind: DockerEngineFailureKind, message: string, options: {
    readonly cause?: unknown;
    readonly httpStatus?: number;
    readonly retryAfterMs?: number | null;
  } = {}) {
    super(sanitize(message), options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DockerEngineError";
    this.httpStatus = options.httpStatus ?? null;
    this.kind = kind;
    this.retryAfterMs = options.retryAfterMs ?? null;
    // An unrecognised HTTP 5xx is the Engine's own trouble and is worth another try; an unrecognised
    // message inside a started download is usually about this disk or kernel and will only repeat.
    this.transient = TRANSIENT_KINDS.has(kind) || (kind === "engine-failure" && (options.httpStatus ?? 0) >= 500);
  }
}

/** Registries hand out signed download links; the signature is a short-lived credential. */
function sanitize(message: string): string {
  return message.replace(/(https?:\/\/[^\s"?]+)\?[^\s"]*/giu, "$1?...").slice(0, MAX_MESSAGE_LENGTH);
}

// "permission denied" is about local files, not about the registry.
const ACCESS_DENIED = /(?<!permission )\bdenied\b|\bunauthorized\b|authentication required|\bforbidden\b/iu;
const NETWORK = new RegExp([
  "dial (?:tcp|udp)",
  "no such host",
  "server misbehaving",
  "time(?:d )?-?out",
  "deadline exceeded",
  "connection (?:refused|reset)",
  "closed network connection",
  "broken pipe",
  "network is unreachable",
  "no route to host",
  "\\bEOF\\b",
  "short read",
  "request canceled",
  "stream error",
  "GOAWAY",
  "proxyconnect",
  // A damaged download: the bytes arrived but are not the ones the registry promised.
  "verification failed",
  "unexpected commit (?:digest|size)",
  // The registry answered with a server error, quoted by the Engine.
  "status[^\\n]*: 5\\d\\d\\b",
].join("|"), "iu");
const NO_SPACE = /no space left on device|disk quota exceeded/iu;
const NOT_FOUND = /\bnot found\b|manifest unknown|name unknown|no matching manifest|does not exist/iu;
const RATE_LIMIT = /toomanyrequests|too many requests|rate limit/iu;

const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  h: 3_600_000,
  m: 60_000,
  ms: 1,
  ns: 1e-6,
  s: 1_000,
  us: 1e-3,
  "µs": 1e-3,
  "μs": 1e-3,
};

/**
 * The Engine drops the registry's Retry-After header, but GitHub repeats it in the message as a Go
 * duration: "toomanyrequests: retry-after: 1m30s, allowed: ...". A bare number means seconds.
 */
function retryAfterFrom(message: string): number | null {
  const value = /retry-after:\s*([\d.a-zµμ]+)/iu.exec(message)?.[1];
  if (value === undefined) return null;
  if (/^\d+$/u.test(value)) return Number(value) * 1_000;
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/gu)];
  if (parts.length === 0) return null;
  return parts.reduce((total, [, amount, unit]) => total + Number(amount) * DURATION_UNIT_MS[unit!]!, 0);
}

function kindOf(message: string, httpStatus: number | undefined): DockerEngineFailureKind {
  if (NO_SPACE.test(message)) return "no-space";
  if (httpStatus === 429 || RATE_LIMIT.test(message)) return "rate-limit";
  if (httpStatus === 401 || httpStatus === 403 || ACCESS_DENIED.test(message)) return "access-denied";
  if (NETWORK.test(message)) return "network";
  if (httpStatus === 404 || NOT_FOUND.test(message)) return "not-found";
  return "engine-failure";
}

export function engineErrorFromMessage(message: string, httpStatus?: number): DockerEngineError {
  const kind = kindOf(message, httpStatus);
  return new DockerEngineError(kind, message, {
    httpStatus,
    retryAfterMs: kind === "rate-limit" ? retryAfterFrom(message) : null,
  });
}
