/**
 * What is on the server right now, before anything is decided. Changes nothing.
 *
 * Exports:
 * - `InstallationFacts` / `InstallationTree`: files, units, Docker resources, the owner.
 * - `collectInstallationFacts`: reads them; without Docker there are no Docker resources, with a
 *   Docker that does not answer there are no facts at all, only an error.
 *
 * Key constructs:
 * - `INSTALLER_ENTRIES`: names the installer, the release controller and `osinara config` create in
 *   `/opt/osinara`. Any other name belongs to the person and is reported in `foreignPaths`.
 */
import { constants } from "node:fs";
import { basename, join } from "node:path";

import { z } from "zod";

import type { HostCommandRunner } from "../contracts.js";
import { technicalCause } from "../docker-setup/command-failure.js";
import { findOnHostPath } from "../docker-setup/setup-host.js";
import { InstallerError } from "../errors.js";
import { OWN_CERTIFICATE_KEY_PATH, OWN_CERTIFICATE_PATH } from "../host-contracts.js";
import {
  BACKUPS_DIR,
  BIN_DIR,
  CONTROLLER_ROOT,
  CURRENT_LINK,
  ENV_PATH,
  INSTALL_STATE_DIR,
  LAUNCHER_PATH,
  MODEL_CONFIG_PATH,
  RELEASE_ENV_PATH,
  RELEASES_DIR,
  REMOVAL_MARKER_PATH,
  TLS_DIR,
  TLS_COMPOSE_PATH,
  TLS_DYNAMIC_DIR,
  TLS_ENV_PATH,
  TLS_ROUTE_PATH,
} from "../host-layout.js";
import { HostCommandError } from "../process-runner.js";
import { findUpdaterUnits, type UpdaterUnit } from "../updater-installation.js";
import { collectDockerResources, NO_DOCKER_RESOURCES, type DockerResources } from "./docker-resources.js";
import { pathOn, TEMPORARY_SUFFIX, unlessAbsent, type InstallationHost } from "./durable-files.js";
import { damagedRecord, readInstallationState, type InstallationState } from "./installation-state.js";
import { readOwnerPresence, type OwnerPresence } from "./owner-presence.js";

export interface InstallationTree {
  /** Files in `/opt/osinara` that no Osinara program creates. */
  readonly foreignPaths: readonly string[];
  /** Only an update the owner approved makes a backup. */
  readonly hasBackups: boolean;
  readonly hasEnvironment: boolean;
  readonly isEmpty: boolean;
  /** Set while an unfinished installation is being removed. */
  readonly removal: { readonly keepCertificates: boolean } | null;
  readonly state: InstallationState | null;
}

export interface InstallationFacts {
  readonly docker: DockerResources;
  /** Neighbours of `/opt/osinara` left by an interrupted preparation or deletion. */
  readonly leftoverDirectories: readonly string[];
  readonly owner: OwnerPresence;
  /** Null when `/opt/osinara` does not exist. */
  readonly tree: InstallationTree | null;
  readonly units: readonly UpdaterUnit[];
}

const INSTALLER_ENTRIES: readonly string[] = [
  BACKUPS_DIR,
  BIN_DIR,
  CURRENT_LINK,
  ENV_PATH,
  INSTALL_STATE_DIR,
  MODEL_CONFIG_PATH,
  RELEASE_ENV_PATH,
  RELEASES_DIR,
  TLS_DIR,
].map((path) => basename(path)).concat(".model-config.lock", ".model-config.transaction");
/** Whatever else lies in `tls/dynamic` belongs to other sites behind the same Traefik. */
const INSTALLER_ROUTES: readonly string[] =
  [TLS_ROUTE_PATH, OWN_CERTIFICATE_PATH, OWN_CERTIFICATE_KEY_PATH].map((path) => basename(path));
const INSTALLER_TLS_ENTRIES: readonly string[] = [TLS_ENV_PATH, TLS_COMPOSE_PATH, TLS_DYNAMIC_DIR].map((path) => basename(path));
const INSTALLER_PROGRAMS: readonly string[] = [LAUNCHER_PATH, CONTROLLER_ROOT].map((path) => basename(path));
const RELEASE_NAME = /^v\d+\.\d+\.\d+$/u;
/** Unfinished replacements: the old installer's, the release controller's, `osinara config`'s. */
const TEMPORARY_ENTRY = /\.tmp-\d+$|^\.(?:current|release\.env)\.tmp\.\d+$|^\.deploy\.\w+$|-\d+-[0-9a-f]{24}$/u;
const removalMarkerSchema = z.object({ keepCertificates: z.boolean() }).strict();

function isInstallerFile(name: string, own: readonly string[]): boolean {
  return own.includes(name) || TEMPORARY_ENTRY.test(name) || name.endsWith(TEMPORARY_SUFFIX);
}

async function exists(host: InstallationHost, path: string): Promise<boolean> {
  return await unlessAbsent(() => host.fs.lstat(path)) !== null;
}

async function readRemovalMarker(host: InstallationHost): Promise<InstallationTree["removal"]> {
  const path = pathOn(host, REMOVAL_MARKER_PATH);
  const text = await unlessAbsent(() => host.fs.readFile(path, "utf8"));
  if (text === null) return null;
  try {
    return removalMarkerSchema.parse(JSON.parse(text));
  } catch (error) {
    throw damagedRecord(path, error);
  }
}

async function foreignEntries(
  host: InstallationHost, directory: string, isOurs: (name: string) => boolean,
): Promise<string[]> {
  const path = pathOn(host, directory);
  const entries = await unlessAbsent(() => host.fs.readdir(path)) ?? [];
  return entries.filter((name) => !isOurs(name)).map((name) => join(path, name));
}

async function collectTree(host: InstallationHost): Promise<InstallationTree | null> {
  const entries = await unlessAbsent(() => host.fs.readdir(host.paths.baseDir));
  if (entries === null) return null;
  const dynamicDirectory = pathOn(host, TLS_DYNAMIC_DIR);
  const routes = await unlessAbsent(() => host.fs.readdir(dynamicDirectory)) ?? [];
  const backups = await unlessAbsent(() => host.fs.readdir(pathOn(host, BACKUPS_DIR))) ?? [];
  return {
    foreignPaths: [
      ...entries.filter((name) => !isInstallerFile(name, INSTALLER_ENTRIES))
        .map((name) => join(host.paths.baseDir, name)),
      ...routes.filter((name) => !isInstallerFile(name, INSTALLER_ROUTES))
        .map((name) => join(dynamicDirectory, name)),
      ...await foreignEntries(host, TLS_DIR, (name) => isInstallerFile(name, INSTALLER_TLS_ENTRIES)),
      ...await foreignEntries(host, BIN_DIR, (name) => isInstallerFile(name, INSTALLER_PROGRAMS)),
      ...await foreignEntries(host, RELEASES_DIR, (name) => RELEASE_NAME.test(name)),
    ],
    hasBackups: backups.length > 0,
    hasEnvironment: entries.includes(basename(ENV_PATH)),
    isEmpty: entries.length === 0,
    removal: await readRemovalMarker(host),
    state: await readInstallationState(host),
  };
}

async function isDockerInstalled(host: InstallationHost): Promise<boolean> {
  return await findOnHostPath({
    isExecutable: async (path) => {
      try {
        await host.fs.access(path, constants.X_OK);
        return true;
      } catch {
        // Absent and not runnable are the same answer to this question.
        return false;
      }
    },
  }, "dockerd");
}

async function collectDocker(
  host: InstallationHost,
  run: HostCommandRunner,
): Promise<{ docker: DockerResources; owner: OwnerPresence }> {
  try {
    const docker = await collectDockerResources(run);
    return { docker, owner: await readOwnerPresence(run, docker.applicationContainers) };
  } catch (error) {
    // Only a failed command says something about Docker; a cancelled installation does not.
    if (!(error instanceof HostCommandError)) throw error;
    // Debian packages the client separately: a client without the service means there is no Docker.
    if (!await isDockerInstalled(host)) {
      return { docker: NO_DOCKER_RESOURCES, owner: { cause: new Error("docker is not installed"), kind: "unknown" } };
    }
    throw new InstallerError(
      "OSINARA_INSTALL_DOCKER_UNREACHABLE",
      "Docker на сервере есть, но не отвечает. Без него не видно, стоит ли здесь уже Osinara",
      { cause: technicalCause(error), hint: "Запустите Docker командой systemctl start docker и повторите ту же команду" },
    );
  }
}

export async function collectInstallationFacts(input: {
  readonly host: InstallationHost;
  readonly run: HostCommandRunner;
}): Promise<InstallationFacts> {
  const { host, run } = input;
  const leftoverDirectories: string[] = [];
  for (const path of [host.paths.stagingDir, host.paths.discardedDir]) {
    if (await exists(host, path)) leftoverDirectories.push(path);
  }
  const tree = await collectTree(host);
  const units = await findUpdaterUnits(host);
  return { ...await collectDocker(host, run), leftoverDirectories, tree, units };
}
