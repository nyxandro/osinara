/**
 * File changes that survive a kill or a power loss: the old content or the new one, never a part.
 *
 * Exports:
 * - `HostFilesystem` / `InstallationHost` / `PRODUCTION_HOST`: files, their owner and the paths an
 *   installation lives in; tests put all three in a temporary directory.
 * - `pathOn`: one of the fixed paths of `host-layout.ts` on this host.
 * - `ensureDirectory`, `replaceFile`, `ensureFile`, `ensureLink`: changes.
 * - `moveTree`, `removePath`, `requireOwnDirectory`: whole directories.
 * - `unlessAbsent`: null instead of "no such file".
 * - `explainFailure`: a failed change in words, with the system reason a person can act on.
 *
 * Every temporary name is fixed: the installation lock leaves one writer, so what a killed run left
 * behind is overwritten instead of piling up.
 */
import type { Stats } from "node:fs";
import { constants } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { dirname } from "node:path";

import { technicalCause } from "../docker-setup/command-failure.js";
import { InstallerError, isInstallerError } from "../errors.js";
import { INSTALLATION_PATHS, relocate, type InstallationPaths } from "../host-layout.js";
import { INSTALL_LOG_PATH } from "../install-log.js";
import { HostCommandError } from "../process-runner.js";

export type HostFilesystem = Pick<
  typeof nodeFs,
  | "access"
  | "lstat"
  | "mkdir"
  | "open"
  | "readdir"
  | "readFile"
  | "readlink"
  | "realpath"
  | "rename"
  | "rm"
  | "symlink"
>;

export interface InstallationHost {
  readonly fs: HostFilesystem;
  /** The account every file of the installation belongs to. */
  readonly owner: { readonly gid: number; readonly uid: number };
  readonly paths: InstallationPaths;
}

export const PRODUCTION_HOST: InstallationHost = Object.freeze({
  fs: nodeFs,
  owner: Object.freeze({ gid: 0, uid: 0 }),
  paths: INSTALLATION_PATHS,
});

export const TEMPORARY_SUFFIX = ".installing";
const ABSENT_CODES: readonly string[] = ["ENOENT", "ENOTDIR"];
const PERMISSION_BITS = 0o777;
const RETRY_HINT = `Повторите ту же команду. Если сбой повторится, подробности записаны в ${INSTALL_LOG_PATH}`;

const FULL_DISK = {
  hint: "Освободите место на диске (сколько занято, покажет команда df -h) и повторите ту же команду",
  reason: "на диске закончилось место",
} as const;
const NO_PERMISSION = {
  hint: "Запустите установку от имени root. Если она уже идёт от root, изменения запрещает защита сервера: напишите в поддержку хостинга",
  reason: "система не разрешает менять эти файлы",
} as const;
const SYSTEM_REASONS: ReadonlyMap<string, { readonly hint: string; readonly reason: string }> = new Map([
  ["EACCES", NO_PERMISSION],
  ["EDQUOT", FULL_DISK],
  ["EIO", {
    hint: "Напишите в поддержку хостинга: диск сервера отвечает с ошибками",
    reason: "диск сервера не смог прочитать или записать данные",
  }],
  ["ENOSPC", FULL_DISK],
  ["EPERM", NO_PERMISSION],
  ["EROFS", {
    hint: "Перезагрузите сервер. Если диск снова доступен только для чтения, напишите в поддержку хостинга",
    reason: "диск доступен только для чтения",
  }],
]);

export function pathOn(host: InstallationHost, path: string): string {
  return relocate(path, host.paths.baseDir);
}

/**
 * An already explained failure passes unchanged: its own words are closer to the cause. "Command failed
 * with code 1" explains nothing, so its output goes to the log and these words go to the person.
 */
export function explainFailure(code: string, message: string, error: unknown): InstallerError {
  if (error instanceof HostCommandError) {
    return new InstallerError(code, message, { cause: technicalCause(error), hint: RETRY_HINT });
  }
  if (isInstallerError(error)) return error;
  const known = SYSTEM_REASONS.get((error as NodeJS.ErrnoException).code ?? "");
  return new InstallerError(code, known === undefined ? message : `${message}: ${known.reason}`, {
    cause: error,
    hint: known?.hint ?? RETRY_HINT,
  });
}

export async function unlessAbsent<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (ABSENT_CODES.includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

function hasMetadata(host: InstallationHost, metadata: Stats, mode: number): boolean {
  return metadata.uid === host.owner.uid
    && metadata.gid === host.owner.gid
    && (metadata.mode & PERMISSION_BITS) === mode;
}

/** A rename reaches the disk only with its directory. */
async function syncDirectory(host: InstallationHost, path: string): Promise<void> {
  const directory = await host.fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** The mode is exact: `mkdir` is narrowed by the umask, and the release controller checks it. */
export async function ensureDirectory(host: InstallationHost, path: string, mode: number): Promise<void> {
  if (await unlessAbsent(() => host.fs.lstat(path)) === null) await host.fs.mkdir(path, { mode });
  const directory = await host.fs.open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    if (!hasMetadata(host, await directory.stat(), mode)) {
      await directory.chown(host.owner.uid, host.owner.gid);
      await directory.chmod(mode);
    }
    await directory.sync();
  } finally {
    await directory.close();
  }
  await syncDirectory(host, dirname(path));
}

/** For a place nobody can see yet; an existing file is an error. */
async function writeNewFile(
  host: InstallationHost,
  path: string,
  bytes: Buffer,
  mode: number,
): Promise<void> {
  const file = await host.fs.open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    mode,
  );
  try {
    await file.chown(host.owner.uid, host.owner.gid);
    await file.chmod(mode);
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function replaceFile(
  host: InstallationHost,
  path: string,
  bytes: Buffer,
  mode: number,
): Promise<void> {
  const temporaryPath = `${path}${TEMPORARY_SUFFIX}`;
  await host.fs.rm(temporaryPath, { force: true });
  try {
    await writeNewFile(host, temporaryPath, bytes, mode);
    await host.fs.rename(temporaryPath, path);
  } catch (error) {
    // The first failure is the useful one; the next run overwrites a leftover anyway.
    await host.fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await syncDirectory(host, dirname(path));
}

/** Compares content, not existence: after a power loss a file may exist and be empty. */
export async function ensureFile(
  host: InstallationHost,
  path: string,
  bytes: Buffer,
  mode: number,
): Promise<void> {
  const metadata = await unlessAbsent(() => host.fs.lstat(path));
  if (
    metadata?.isFile()
    && hasMetadata(host, metadata, mode)
    && bytes.equals(await host.fs.readFile(path))
  ) return;
  await replaceFile(host, path, bytes, mode);
}

export async function ensureLink(host: InstallationHost, path: string, target: string): Promise<void> {
  const metadata = await unlessAbsent(() => host.fs.lstat(path));
  if (metadata?.isSymbolicLink() && await host.fs.readlink(path) === target) return;
  const temporaryPath = `${path}${TEMPORARY_SUFFIX}`;
  await host.fs.rm(temporaryPath, { force: true });
  await host.fs.symlink(target, temporaryPath);
  await host.fs.rename(temporaryPath, path);
  await syncDirectory(host, dirname(path));
}

/** A link or someone else's directory in this place means the tree is not the installer's to delete. */
export async function requireOwnDirectory(host: InstallationHost, path: string): Promise<void> {
  const metadata = await host.fs.lstat(path);
  if (
    metadata.isDirectory()
    && metadata.uid === host.owner.uid
    && metadata.gid === host.owner.gid
    && await host.fs.realpath(path) === path
  ) return;
  throw new InstallerError(
    "OSINARA_INSTALL_DIRECTORY_UNTRUSTED",
    `Папка ${path} создана не установщиком: это ссылка на другое место или у неё другой владелец. Удалять её программа не будет`,
    { hint: `Посмотрите, что это за папка (ls -ld ${path}). Если она не нужна, переименуйте её и повторите ту же команду` },
  );
}

export async function moveTree(host: InstallationHost, from: string, to: string): Promise<void> {
  await host.fs.rename(from, to);
  await syncDirectory(host, dirname(to));
}

export async function removePath(host: InstallationHost, path: string): Promise<void> {
  if (await unlessAbsent(() => host.fs.lstat(path)) === null) return;
  await host.fs.rm(path, { force: true, recursive: true });
  await syncDirectory(host, dirname(path));
}
