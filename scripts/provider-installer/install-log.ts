/**
 * Technical log of the installer: what the screen does not show, without secrets.
 *
 * Exports:
 * - `INSTALL_LOG_PATH`: where the log of a real server lives.
 * - `createInstallLog`: append-only JSON lines, mode 0600, UTC time; the file appears on first write.
 *
 * Key constructs:
 * - `createRedactor`: registered literals first, then shapes that are secret whatever their source.
 * - `toLoggable`: errors with their stack and whole cause chain, which plain JSON would drop.
 * - A log that cannot be written never stops an installation; the person is told once.
 */
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

import type { InstallLog } from "./contracts.js";

export const INSTALL_LOG_PATH = "/var/log/osinara-install.log";

const LOG_MODE = 0o600;
const REDACTED = "[СКРЫТО]";
/** Shorter strings are typing mistakes, not keys; hiding them would blot out unrelated log text. */
const MINIMUM_SECRET_LENGTH = 6;

const SECRET_FIELD = /(?:api[_-]?key|[_-]key|token|secret|password|credentials?|authorization)$/iu;
const SECRET_SHAPES: readonly (readonly [RegExp, string])[] = [
  // Telegram bot token; in Bot API addresses it follows the word "bot" without a separator.
  [/(?<!\d)\d{6,12}(?::|%3A)[A-Za-z0-9_-]{30,}/giu, REDACTED],
  [
    /\b([A-Z0-9_]*(?:API_?KEY|_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?))\s*=\s*(?:'[^']*'|"[^"]*"|[^\s&]+)/giu,
    `$1=${REDACTED}`,
  ],
  // A bare key of a model service or Groq, for one pasted where nobody expected it.
  [/\b(?:sk|gsk|oc_sk)[-_][A-Za-z0-9_-]{16,}/gu, REDACTED],
  [/\b(Bearer|Basic)\s+[^\s"',]+/giu, `$1 ${REDACTED}`],
  [/:\/\/([^\s:/@]*):([^\s@/]+)@/gu, `://$1:${REDACTED}@`],
  // The owner link hands the whole assistant to whoever opens it first.
  [/(t\.me\/[^\s?]+\?start=)[^\s"'&]+/giu, `$1${REDACTED}`],
];

const FAILURE_REASONS: ReadonlyMap<string, string> = new Map([
  ["EACCES", "нет прав на запись, нужен пользователь root"],
  ["EDQUOT", "на диске закончилось место"],
  ["ELOOP", "на месте файла стоит ссылка на другой файл"],
  ["ENOSPC", "на диске закончилось место"],
  ["EPERM", "нет прав на запись, нужен пользователь root"],
  ["EROFS", "диск доступен только для чтения"],
]);

interface Redactor {
  readonly add: (secret: string) => void;
  readonly clean: (text: string) => string;
}

function createRedactor(): Redactor {
  const literals = new Set<string>();
  return {
    add: (secret) => {
      const literal = secret.trim();
      if (literal.length < MINIMUM_SECRET_LENGTH) return;
      literals.add(literal);
      // Failed requests quote their address, where the same value is percent-encoded.
      if (!/\p{Surrogate}/u.test(literal)) literals.add(encodeURIComponent(literal));
    },
    clean: (text) => {
      // Longest first: a secret that contains another one must not leave its tail behind.
      const hidden = [...literals]
        .sort((left, right) => right.length - left.length)
        .reduce((current, literal) => current.replaceAll(literal, REDACTED), text);
      return SECRET_SHAPES.reduce(
        (current, [shape, replacement]) => current.replace(shape, replacement),
        hidden,
      );
    },
  };
}

function toLoggable(value: unknown, clean: Redactor["clean"], parents: readonly object[] = []): unknown {
  if (typeof value === "string") return clean(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object" || value === null) return value;
  if (parents.includes(value)) return "[circular]";
  if (value instanceof Uint8Array) return `[${value.byteLength} bytes]`;
  if (value instanceof Date || value instanceof URL) return clean(String(value));

  const path = [...parents, value];
  if (Array.isArray(value)) return value.map((item) => toLoggable(item, clean, path));

  const fields: [string, unknown][] = Object.entries(value);
  if (value instanceof Error) {
    fields.unshift(["name", value.name], ["message", value.message], ["stack", value.stack]);
    if (value.cause !== undefined) fields.push(["cause", value.cause]);
    if (value instanceof AggregateError) fields.push(["errors", value.errors]);
  }
  return Object.fromEntries(fields.map(([name, field]) => [
    clean(name),
    typeof field === "string" && SECRET_FIELD.test(name) ? REDACTED : toLoggable(field, clean, path),
  ]));
}

function openLogFile(path: string): number {
  mkdirSync(dirname(path), { recursive: true });
  // O_NOFOLLOW: root must not be led to append into a file someone else pointed at.
  const descriptor = openSync(
    path,
    constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
    LOG_MODE,
  );
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error(`${path} is not a regular file`);
    fchmodSync(descriptor, LOG_MODE);
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

function describeLogFailure(path: string, error: unknown): string {
  const systemCode = error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
  const technical = systemCode ?? (error instanceof Error ? error.message : String(error));
  const reason = FAILURE_REASONS.get(technical) ?? `ошибка ${technical}`;
  return `! Не удалось записать журнал ${path}: ${reason}. Работа продолжается, `
    + "но подробностей возможного сбоя в этом файле не будет (OSINARA_INSTALL_LOG_UNAVAILABLE)";
}

export interface InstallLogOptions {
  readonly now?: () => Date;
  readonly path: string;
  /** Receives one Russian line, once, when the log cannot be written. */
  readonly reportFailure?: (message: string) => void;
}

export function createInstallLog({
  now = () => new Date(),
  path,
  reportFailure = (message) => void process.stderr.write(`${message}\n`),
}: InstallLogOptions): InstallLog {
  const redactor = createRedactor();
  let descriptor: number | undefined;
  let failureReported = false;

  return {
    path,
    redact: redactor.add,
    write: (event, details) => {
      try {
        const entry = {
          time: now().toISOString(),
          event,
          ...(details === undefined ? {} : { details: toLoggable(details, redactor.clean) }),
        };
        descriptor ??= openLogFile(path);
        writeSync(descriptor, `${JSON.stringify(entry)}\n`);
      } catch (error) {
        if (failureReported) return;
        failureReported = true;
        reportFailure(describeLogFailure(path, error));
      }
    },
  };
}
