/**
 * Files of `/opt/osinara` before anything is started in Docker.
 *
 * Exports:
 * - `ReleaseFiles` / `TlsFile`: contents the caller has already validated and rendered.
 * - `stageInstallation`: prepares the whole tree next to its place and shows it with one rename, so
 *   `/opt/osinara` is either absent or complete, with its state file inside.
 * - `restageRelease`: puts a newer release into an unfinished installation; `.env` is never touched,
 *   because the database accepts only the password it was created with.
 *
 * Modes and paths are the release controller's (`scripts/production-deploy/`).
 */
import { basename, dirname, join, normalize } from "node:path";

import { isVersionAtLeast } from "../docker-setup/docker-status.js";
import { InstallerError } from "../errors.js";
import {
  CURRENT_LINK,
  ENV_PATH,
  INSTALL_STATE_DIR,
  INSTALL_STATE_PATH,
  MANIFEST_NAME,
  MODEL_CONFIG_PATH,
  RELEASE_COMPOSE_NAME,
  RELEASE_ENV_NAME,
  RELEASE_ENV_PATH,
  releaseDirectory,
  RELEASES_DIR,
  relocate,
  TLS_DIR,
  TLS_DYNAMIC_DIR,
} from "../host-layout.js";
import {
  ensureDirectory,
  ensureFile,
  ensureLink,
  explainFailure,
  moveTree,
  pathOn,
  removePath,
  unlessAbsent,
  type InstallationHost,
} from "./durable-files.js";
import {
  readInstallationState,
  serializeInstallationState,
  STATE_DIRECTORY_MODE,
  STATE_FILE_MODE,
  updateInstallationState,
  type InstallationState,
} from "./installation-state.js";

const DIRECTORY_MODE = 0o750;
const PUBLIC_FILE_MODE = 0o644;
const SECRET_FILE_MODE = 0o600;

export interface ReleaseFiles {
  readonly compose: Buffer;
  /** Image references of the release, `release.env`. */
  readonly environment: Buffer;
  readonly manifest: Buffer;
  readonly version: string;
}

export interface TlsFile {
  readonly bytes: Buffer;
  readonly mode: number;
  /** Inside `tls/`, for example `.env` or `dynamic/osinara.yaml`. */
  readonly path: string;
}

async function putRelease(host: InstallationHost, baseDir: string, release: ReleaseFiles): Promise<void> {
  const directory = relocate(releaseDirectory(release.version), baseDir);
  await ensureDirectory(host, relocate(RELEASES_DIR, baseDir), DIRECTORY_MODE);
  await ensureDirectory(host, directory, DIRECTORY_MODE);
  await ensureFile(host, join(directory, RELEASE_ENV_NAME), release.environment, SECRET_FILE_MODE);
  await ensureFile(host, join(directory, RELEASE_COMPOSE_NAME), release.compose, PUBLIC_FILE_MODE);
  await ensureFile(host, join(directory, MANIFEST_NAME), release.manifest, PUBLIC_FILE_MODE);
}

/** The release controller keeps the global copy equal to the selected release, in this order. */
async function selectRelease(host: InstallationHost, baseDir: string, release: ReleaseFiles): Promise<void> {
  // The link names the final place even while the tree is still being prepared next to it.
  await ensureLink(host, relocate(CURRENT_LINK, baseDir), pathOn(host, releaseDirectory(release.version)));
  await ensureFile(host, relocate(RELEASE_ENV_PATH, baseDir), release.environment, SECRET_FILE_MODE);
}

async function putTlsFiles(host: InstallationHost, baseDir: string, files: readonly TlsFile[]): Promise<void> {
  await ensureDirectory(host, relocate(TLS_DIR, baseDir), DIRECTORY_MODE);
  await ensureDirectory(host, relocate(TLS_DYNAMIC_DIR, baseDir), DIRECTORY_MODE);
  const allowedDirectories = [".", basename(TLS_DYNAMIC_DIR)];
  for (const { bytes, mode, path } of files) {
    if (normalize(path) !== path || !allowedDirectories.includes(dirname(path))) {
      throw new Error(`unexpected path of a TLS file: ${path}`);
    }
    await ensureFile(host, join(relocate(TLS_DIR, baseDir), path), bytes, mode);
  }
}

/** The release controller refuses to run from behind a link, so updates would never be installed. */
async function preparePhysicalParent(host: InstallationHost): Promise<void> {
  const parent = dirname(host.paths.baseDir);
  await host.fs.mkdir(parent, { mode: 0o755, recursive: true });
  const actual = await host.fs.realpath(parent);
  if (actual === parent) return;
  throw new InstallerError(
    "OSINARA_INSTALL_HOST_PATH_INVALID",
    `Папка ${parent} на этом сервере — ссылка на ${actual}. Osinara в такой папке не сможет обновляться`,
    { hint: `Замените ссылку настоящей папкой ${parent} или возьмите сервер, где ${parent} — обычная папка, и повторите ту же команду` },
  );
}

export async function stageInstallation(input: {
  /** `.env` with every secret of the installation. */
  readonly environment: Buffer;
  readonly host: InstallationHost;
  readonly modelConfig: Buffer;
  readonly release: ReleaseFiles;
  readonly state: InstallationState;
  readonly tlsFiles: readonly TlsFile[];
}): Promise<void> {
  const { host, release, state } = input;
  const { baseDir, stagingDir } = host.paths;
  if (state.phase !== "staged" || state.releaseVersion !== release.version) {
    throw new Error("a new installation starts at phase staged with its own release");
  }
  if (await unlessAbsent(() => host.fs.lstat(baseDir)) !== null) {
    throw new InstallerError(
      "OSINARA_INSTALL_EXISTING_STATE",
      `На сервере уже есть ${baseDir}, поэтому новые файлы туда не записаны`,
      { hint: "Повторите ту же команду: программа проверит, что там стоит, и подскажет, что делать" },
    );
  }
  try {
    await preparePhysicalParent(host);
    await removePath(host, stagingDir);
    await ensureDirectory(host, stagingDir, DIRECTORY_MODE);
    await ensureFile(host, relocate(ENV_PATH, stagingDir), input.environment, SECRET_FILE_MODE);
    await ensureFile(host, relocate(MODEL_CONFIG_PATH, stagingDir), input.modelConfig, PUBLIC_FILE_MODE);
    await putRelease(host, stagingDir, release);
    await selectRelease(host, stagingDir, release);
    await putTlsFiles(host, stagingDir, input.tlsFiles);
    await ensureDirectory(host, relocate(INSTALL_STATE_DIR, stagingDir), STATE_DIRECTORY_MODE);
    await ensureFile(
      host, relocate(INSTALL_STATE_PATH, stagingDir), serializeInstallationState(state), STATE_FILE_MODE,
    );
    await moveTree(host, stagingDir, baseDir);
  } catch (error) {
    throw explainFailure("OSINARA_INSTALL_STAGE_FAILED", "Не удалось записать файлы Osinara на диск", error);
  }
}

/** Returns the new state. The state is written last, so an interrupted call is simply repeated. */
export async function restageRelease(input: {
  readonly host: InstallationHost;
  readonly release: ReleaseFiles;
  readonly tlsFiles: readonly TlsFile[];
}): Promise<InstallationState> {
  const { host, release } = input;
  const state = await readInstallationState(host);
  if (state === null || state.phase === "done") {
    throw new Error("only an unfinished installation takes a release from the installer");
  }
  if (!isVersionAtLeast(release.version, state.releaseVersion)) {
    throw new InstallerError(
      "OSINARA_INSTALL_DOWNGRADE_REFUSED",
      `Установка начата с версии ${state.releaseVersion}, а эта программа ставит более старую ${release.version}. База данных к старой версии не возвращается`,
      { hint: "Запустите установку командой со страницы Osinara: она скачает последнюю версию программы" },
    );
  }
  try {
    await putRelease(host, host.paths.baseDir, release);
    await putTlsFiles(host, host.paths.baseDir, input.tlsFiles);
    await selectRelease(host, host.paths.baseDir, release);
  } catch (error) {
    throw explainFailure(
      "OSINARA_INSTALL_STAGE_FAILED", `Не удалось записать на диск файлы версии ${release.version}`, error,
    );
  }
  // The program always carries its own release, so both versions move together.
  return await updateInstallationState(host, { cliVersion: release.version, releaseVersion: release.version });
}
