/**
 * Identity of the server's operating system.
 *
 * Exports:
 * - `OsRelease`: the fields of os-release the installer decides by.
 * - `parseOsRelease`: reads the file format, where values are quoted the way a shell quotes them.
 */
export interface OsRelease {
  readonly id: string;
  /** Families the system declares itself compatible with, e.g. `debian` for Linux Mint. */
  readonly idLike: readonly string[];
  readonly prettyName: string;
  /** Absent on rolling distributions such as Debian testing. */
  readonly versionId: string | null;
}

function unquote(value: string): string {
  const quote = value[0];
  if (value.length < 2 || (quote !== "\"" && quote !== "'") || value.at(-1) !== quote) return value;
  const inner = value.slice(1, -1);
  return quote === "\"" ? inner.replace(/\\(["$`\\])/gu, "$1") : inner;
}

/** Null when the file names no system at all, so nothing can be concluded from it. */
export function parseOsRelease(text: string): OsRelease | null {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/u.exec(line.trim());
    if (match) fields.set(match[1]!, unquote(match[2]!));
  }
  const id = fields.get("ID");
  if (!id) return null;
  return {
    id,
    idLike: (fields.get("ID_LIKE") ?? "").split(/\s+/u).filter((family) => family !== ""),
    prettyName: fields.get("PRETTY_NAME") || id,
    versionId: fields.get("VERSION_ID") || null,
  };
}
