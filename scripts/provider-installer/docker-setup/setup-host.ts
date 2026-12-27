/**
 * Files and time as the Docker setup sees them.
 *
 * Exports:
 * - `SetupHost`: everything the setup needs besides subprocesses and the network.
 * - `createSetupHost`: the real server.
 * - `findOnHostPath`: whether a command exists where host commands are run from.
 */
import { constants } from "node:fs";
import { access, chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { SAFE_HOST_PATH } from "../process-runner.js";

export interface SetupHost {
  /** Creates it when missing, open for reading: apt gives up root rights before it reads keys. */
  readonly createDirectory: (path: string) => Promise<void>;
  readonly isExecutable: (path: string) => Promise<boolean>;
  /** Null when the directory does not exist. */
  readonly listDirectory: (path: string) => Promise<readonly string[] | null>;
  readonly now: () => number;
  /** Null when the file does not exist. */
  readonly readText: (path: string) => Promise<string | null>;
  /** A missing file is not an error. */
  readonly remove: (path: string) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** Replaces the file; every user may read it. */
  readonly writeText: (path: string, text: string) => Promise<void>;
}

async function nullWhenAbsent<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function createSetupHost(): SetupHost {
  return {
    createDirectory: async (path) => {
      // The process umask may close a new directory to apt's own user; an existing one is not touched.
      if (await mkdir(path, { recursive: true }) !== undefined) await chmod(path, 0o755);
    },
    isExecutable: async (path) => {
      try {
        await access(path, constants.X_OK);
        return true;
      } catch {
        // Absent and not runnable are the same answer to this question.
        return false;
      }
    },
    listDirectory: (path) => nullWhenAbsent(() => readdir(path)),
    now: () => Date.now(),
    readText: (path) => nullWhenAbsent(() => readFile(path, "utf8")),
    remove: (path) => rm(path, { force: true }),
    rename,
    sleep: async (milliseconds) => {
      await delay(milliseconds);
    },
    writeText: async (path, text) => {
      await writeFile(path, text, { mode: 0o644 });
      // An existing file keeps its old mode otherwise, and the umask narrows a new one.
      await chmod(path, 0o644);
    },
  };
}

export async function findOnHostPath(host: Pick<SetupHost, "isExecutable">, command: string): Promise<boolean> {
  for (const directory of SAFE_HOST_PATH.split(":")) {
    if (await host.isExecutable(join(directory, command))) return true;
  }
  return false;
}
