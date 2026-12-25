/**
 * Root-owned file layout of a host installed with `osinara install`.
 *
 * Exports:
 * - Fixed paths shared by the installer, operator commands, and the release controller.
 * - `InstallationPaths` / `INSTALLATION_PATHS`: the few roots that tests move to a temporary place.
 * - `relocate`: one of the fixed paths inside another base directory.
 * - `releaseDirectory`: the directory one release version occupies.
 * - `resolveCurrentRelease`: the release `current` selects, resolved once per command.
 *
 * The layout is the release controller's (`scripts/production-deploy/`): releases live in
 * `releases/vX.Y.Z`, `current` selects one, and the controller switches it on every update.
 */
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

import { InstallerError } from "./errors.js";

export const BASE_DIR = "/opt/osinara";
export const ENV_PATH = `${BASE_DIR}/.env`;
export const MODEL_CONFIG_PATH = `${BASE_DIR}/agent-model-providers.json`;
export const RELEASES_DIR = `${BASE_DIR}/releases`;
export const CURRENT_LINK = `${BASE_DIR}/current`;
// The controller keeps this copy of the current release's image references up to date.
export const RELEASE_ENV_PATH = `${BASE_DIR}/release.env`;
export const BACKUPS_DIR = `${BASE_DIR}/backups`;
// Written only by this installer: how far the installation got. Kept forever once it is finished.
export const INSTALL_STATE_DIR = `${BASE_DIR}/.install`;
export const INSTALL_STATE_PATH = `${INSTALL_STATE_DIR}/state.json`;
// Exists while an unfinished installation is being removed.
export const REMOVAL_MARKER_PATH = `${INSTALL_STATE_DIR}/removing`;
export const TLS_DIR = `${BASE_DIR}/tls`;
export const TLS_ENV_PATH = `${TLS_DIR}/.env`;
export const TLS_COMPOSE_PATH = `${TLS_DIR}/compose.yaml`;
export const TLS_DYNAMIC_DIR = `${TLS_DIR}/dynamic`;
export const TLS_ROUTE_PATH = `${TLS_DYNAMIC_DIR}/osinara.yaml`;
export const BIN_DIR = `${BASE_DIR}/bin`;
export const LAUNCHER_PATH = `${BIN_DIR}/production-deploy.sh`;
export const CONTROLLER_ROOT = `${BIN_DIR}/controller`;
export const SYSTEMD_UNIT_DIR = "/etc/systemd/system";
export const INSTALL_LOCK_PATH = "/run/osinara-install.lock";
export const DEPLOY_LOCK_PATH = "/run/lock/osinara-production-deploy.lock";
// The released graph, the same file production runs; see `release_compose_path`.
export const RELEASE_COMPOSE_NAME = "compose.production.yaml";
export const MANIFEST_NAME = "osinara-deployment.json";
export const RELEASE_ENV_NAME = "release.env";

const RELEASE_DIRECTORY_PATTERN = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;

export interface InstallationPaths {
  /** The whole installation: appears by one rename and disappears by one rename. */
  readonly baseDir: string;
  /** Where the installation is moved before it is deleted. */
  readonly discardedDir: string;
  /** Where the installation is prepared before it appears. */
  readonly stagingDir: string;
  readonly systemdDir: string;
}

// Neighbours of the base directory: a rename is atomic only inside one filesystem.
export const INSTALLATION_PATHS: InstallationPaths = Object.freeze({
  baseDir: BASE_DIR,
  discardedDir: `${dirname(BASE_DIR)}/.osinara-discarded`,
  stagingDir: `${dirname(BASE_DIR)}/.osinara-staging`,
  systemdDir: SYSTEMD_UNIT_DIR,
});

/** The same place inside another base directory: a staging copy or a test tree. */
export function relocate(path: string, baseDir: string): string {
  return join(baseDir, relative(BASE_DIR, path));
}

export interface CurrentRelease {
  readonly composePath: string;
  readonly directory: string;
  readonly manifestPath: string;
  readonly releaseEnvPath: string;
}

export function releaseDirectory(version: string): string {
  return join(RELEASES_DIR, `v${version}`);
}

/** Resolved once, so a release switch during a command cannot mix files of two releases. */
export async function resolveCurrentRelease(
  currentLink: string = CURRENT_LINK,
  releasesDir: string = RELEASES_DIR,
): Promise<CurrentRelease> {
  let directory: string;
  try {
    if (!(await lstat(currentLink)).isSymbolicLink()) throw new Error("current is not a symbolic link");
    directory = await realpath(currentLink);
  } catch (error) {
    throw invalidCurrentRelease(currentLink, error);
  }
  if (dirname(directory) !== await realpath(releasesDir)
    || !RELEASE_DIRECTORY_PATTERN.test(basename(directory))) {
    throw invalidCurrentRelease(currentLink, new Error(`current resolves to ${directory}`));
  }
  return {
    composePath: join(directory, RELEASE_COMPOSE_NAME),
    directory,
    manifestPath: join(directory, MANIFEST_NAME),
    releaseEnvPath: join(directory, RELEASE_ENV_NAME),
  };
}

function invalidCurrentRelease(currentLink: string, cause: unknown): InstallerError {
  return new InstallerError(
    "OSINARA_OPERATION_RELEASE_INVALID",
    `Ссылка ${currentLink} не указывает на установленную версию Osinara`,
    { cause, hint: "Посмотрите, чем закончилось последнее обновление: journalctl -u osinara-deploy.service" },
  );
}
