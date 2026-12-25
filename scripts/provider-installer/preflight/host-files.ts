/**
 * Read-only view of the server's files for the checks before installation.
 *
 * Exports:
 * - `HostFiles`: what the checks read; tests replace it with a table.
 * - `createHostFiles`: the real file system.
 */
import { lstat, readdir, readFile, readlink, stat, statfs } from "node:fs/promises";

export interface FilesystemUsage {
  /** Equal for two paths exactly when they share one filesystem. */
  readonly device: number;
  readonly freeBytes: number;
  readonly totalBytes: number;
}

export interface HostFiles {
  /** Null when the path does not exist. */
  readonly filesystem: (path: string) => Promise<FilesystemUsage | null>;
  readonly isDirectory: (path: string) => Promise<boolean>;
  /** Null when the directory is gone or closed to this user. */
  readonly listDirectory: (path: string) => Promise<readonly string[] | null>;
  /** Null when the link is gone or closed to this user. */
  readonly readLink: (path: string) => Promise<string | null>;
  /** Null when the file does not exist. */
  readonly readText: (path: string) => Promise<string | null>;
}

/** ESRCH: the process behind a /proc entry ended between listing and reading. */
const ABSENT_CODES = ["ENOENT", "ENOTDIR", "ESRCH"] as const;
const CLOSED_CODES = [...ABSENT_CODES, "EACCES", "EPERM"] as const;

async function nullOn<T>(codes: readonly string[], read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && codes.includes(code)) return null;
    throw error;
  }
}

export function createHostFiles(): HostFiles {
  return {
    filesystem: (path) => nullOn(ABSENT_CODES, async () => {
      const usage = await statfs(path);
      return {
        device: (await stat(path)).dev,
        // Blocks reserved for root are left out, as in `df`: the person compares with its output.
        freeBytes: usage.bavail * usage.bsize,
        totalBytes: usage.blocks * usage.bsize,
      };
    }),
    isDirectory: async (path) =>
      (await nullOn(ABSENT_CODES, async () => (await lstat(path)).isDirectory())) ?? false,
    listDirectory: (path) => nullOn(CLOSED_CODES, () => readdir(path)),
    readLink: (path) => nullOn(CLOSED_CODES, () => readlink(path)),
    readText: (path) => nullOn(ABSENT_CODES, () => readFile(path, "utf8")),
  };
}
