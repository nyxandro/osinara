/**
 * Keeps the values of `/opt/osinara/.env` out of the log.
 *
 * Exports:
 * - `redactEnvironment`: registers every value of the file as a secret before Docker reads it.
 *
 * Compose quotes the broken line of a damaged file in its error, without the name in front of the value,
 * so no pattern recognises the key in it. The reader is deliberately tolerant: a line that is broken is
 * exactly the one whose content would be quoted.
 */
import type { InstallLog } from "./contracts.js";

/** Bindings of the server that help to understand a log and open nothing. */
const PUBLIC_NAMES: ReadonlySet<string> = new Set(["OSINARA_SERVER_ADDRESSES", "PUBLIC_BASE_URL", "TELEGRAM_BOT_USERNAME"]);

export function redactEnvironment(log: Pick<InstallLog, "redact">, environment: Buffer | string): void {
  for (const line of environment.toString("utf8").split("\n")) {
    const separator = line.indexOf("=");
    if (line.trimStart().startsWith("#")) continue;
    if (separator !== -1 && PUBLIC_NAMES.has(line.slice(0, separator).trim())) continue;
    const value = line.slice(separator + 1).trim();
    for (const secret of [value, value.replace(/^['"]|['"]$/gu, "")]) log.redact(secret);
  }
}
