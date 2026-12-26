/**
 * Self-updating deployment controller on a host installed with `osinara install`.
 *
 * Exports:
 * - `UPDATER_HOST_COMMANDS` / `findMissingHostCommands`: host tools the controller runs.
 * - `UpdaterUnit` / `findUpdaterUnits`: the systemd unit files present under the controller's names.
 * - `ensureUpdaterFromImage`: brings the controller and units to what the release app image carries.
 * - `enableUpdater`, `removeUpdater`, `assertUpdaterActive`: the systemd side.
 *
 * Key constructs:
 * - The release app image is the only source. Its digest is bound by the release manifest, and
 *   every later update takes its controller from the same place (`scripts/production-deploy/`).
 * - Every run repeats every step and compares content, not existence: after a kill or a power loss a
 *   file may be missing, old or empty. What the launcher starts is switched by single renames.
 * - Owner and modes are the ones the launcher verifies before each run.
 */
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { basename, join } from "node:path";

import type { HostCommandRunner } from "./contracts.js";
import { technicalCause } from "./docker-setup/command-failure.js";
import { InstallerError } from "./errors.js";
import { BIN_DIR, CONTROLLER_ROOT, INSTALL_STATE_DIR, LAUNCHER_PATH } from "./host-layout.js";
import {
  ensureDirectory,
  ensureFile,
  ensureLink,
  explainFailure,
  pathOn,
  removePath,
  TEMPORARY_SUFFIX,
  unlessAbsent,
  type InstallationHost,
} from "./state/durable-files.js";

/** Everything `production-deploy` requires (`require_server_boundary`) plus bash and systemd. */
export const UPDATER_HOST_COMMANDS = [
  "awk", "bash", "cmp", "curl", "df", "docker", "find", "flock", "install", "jq", "ln", "mktemp",
  "mv", "readlink", "sha256sum", "sort", "stat", "systemctl", "tail", "tar",
] as const;

const DEPLOY_IMAGE_DIR = "/app/deploy";
const CONTROLLER_FILE_PATTERN = /^[a-z0-9-]+\.sh$/u;
const LAUNCHER_FILE = "launcher.sh";
const REQUIRED_CONTROLLER_FILES = [LAUNCHER_FILE, "main.sh"] as const;
const UPDATER_SERVICE = "osinara-deploy.service";
const UPDATER_TIMER = "osinara-deploy.timer";
const UPDATER_UNITS = [UPDATER_SERVICE, UPDATER_TIMER] as const;
const COMMAND_TIMEOUT_MS = 5 * 60 * 1_000;
const DIRECTORY_MODE = 0o750;
const CONTROLLER_FILE_MODE = 0o640;
const LAUNCHER_MODE = 0o750;
const UNIT_MODE = 0o644;
const STAGING_MODE = 0o700;
const STAGING_DIR = `${INSTALL_STATE_DIR}/deploy`;

export interface UpdaterUnit {
  readonly path: string;
  /** False for a file under the same name that starts something else than Osinara's update program. */
  readonly runsOsinara: boolean;
}

/** What the image carries, in memory: nothing is installed from a directory a kill could cut short. */
interface DeployTree {
  readonly controller: ReadonlyMap<string, Buffer>;
  readonly units: ReadonlyMap<string, Buffer>;
}

export async function findMissingHostCommands(
  searchDirs: readonly string[],
  commands: readonly string[],
): Promise<string[]> {
  const missing: string[] = [];
  for (const command of commands) {
    let found = false;
    for (const directory of searchDirs) {
      try {
        await access(join(directory, command), constants.X_OK);
        found = true;
        break;
      } catch {
        // A search path entry without this executable is the ordinary case; try the next one.
      }
    }
    if (!found) missing.push(command);
  }
  return missing;
}

function updaterUnitPaths(host: InstallationHost): string[] {
  return UPDATER_UNITS.map((unit) => join(host.paths.systemdDir, unit));
}

export async function findUpdaterUnits(host: InstallationHost): Promise<UpdaterUnit[]> {
  const units: UpdaterUnit[] = [];
  for (const path of updaterUnitPaths(host)) {
    const text = await unlessAbsent(() => host.fs.readFile(path, "utf8"));
    if (text === null) continue;
    const runsOsinara = text.includes(`ExecStart=${LAUNCHER_PATH}\n`) || text.includes(`Unit=${UPDATER_SERVICE}\n`);
    units.push({ path, runsOsinara });
  }
  return units;
}

async function systemctl(run: HostCommandRunner, args: readonly string[]): Promise<void> {
  await run({ args, command: "systemctl", timeoutMs: COMMAND_TIMEOUT_MS });
}

function invalidDeployTree(reason: string, cause?: unknown): InstallerError {
  return new InstallerError(
    "OSINARA_INSTALL_UPDATER_INVALID",
    `В скачанной версии Osinara испорчена программа обновлений (${reason}), поэтому она не установлена`,
    {
      ...(cause === undefined ? {} : { cause: technicalCause(cause) }),
      hint: "Повторите ту же команду. Если сбой повторится, это ошибка выпуска: сообщите о ней на https://github.com/nyxandro/osinara/issues",
    },
  );
}

async function requireEntryType(
  host: InstallationHost,
  path: string,
  type: "directory" | "file",
): Promise<void> {
  const metadata = await host.fs.lstat(path);
  if (!(type === "directory" ? metadata.isDirectory() : metadata.isFile())) {
    throw invalidDeployTree(`${basename(path)} — не обычный файл или папка`);
  }
}

/** The image tree is exactly `controller/` with flat modules and `systemd/` with the two units. */
async function readDeployTree(host: InstallationHost, root: string): Promise<DeployTree> {
  const top = (await host.fs.readdir(root)).sort();
  if (top.join(",") !== "controller,systemd") throw invalidDeployTree(`лишние записи: ${top.join(", ")}`);
  await requireEntryType(host, join(root, "controller"), "directory");
  await requireEntryType(host, join(root, "systemd"), "directory");

  const controller = new Map<string, Buffer>();
  for (const name of (await host.fs.readdir(join(root, "controller"))).sort()) {
    if (!CONTROLLER_FILE_PATTERN.test(name)) throw invalidDeployTree(`неожиданный файл ${name}`);
    await requireEntryType(host, join(root, "controller", name), "file");
    controller.set(name, await host.fs.readFile(join(root, "controller", name)));
  }
  for (const name of REQUIRED_CONTROLLER_FILES) {
    if (!controller.get(name)?.length) throw invalidDeployTree(`нет ${name}`);
  }

  const unitNames = (await host.fs.readdir(join(root, "systemd"))).sort();
  if (unitNames.join(",") !== UPDATER_UNITS.join(",")) {
    throw invalidDeployTree(`файлы systemd: ${unitNames.join(", ")}`);
  }
  const units = new Map<string, Buffer>();
  for (const name of UPDATER_UNITS) {
    await requireEntryType(host, join(root, "systemd", name), "file");
    units.set(name, await host.fs.readFile(join(root, "systemd", name)));
  }
  return { controller, units };
}

/** The same syntax check the running controller applies to the controller of every update. */
async function requireValidShell(
  directory: string,
  files: Iterable<string>,
  run: HostCommandRunner,
): Promise<void> {
  for (const name of files) {
    try {
      await run({ args: ["-n", join(directory, name)], command: "bash", timeoutMs: COMMAND_TIMEOUT_MS });
    } catch (error) {
      throw invalidDeployTree(`ошибка в файле ${name}`, error);
    }
  }
}

async function takeDeployTree(
  host: InstallationHost,
  run: HostCommandRunner,
  appImage: string,
): Promise<DeployTree> {
  const archive = await run({
    args: [
      "run", "--rm", "--network", "none", "--entrypoint", "/bin/tar", appImage,
      "-c", "-C", DEPLOY_IMAGE_DIR, ".",
    ],
    command: "docker",
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  const stagingDir = pathOn(host, STAGING_DIR);
  await removePath(host, stagingDir);
  await ensureDirectory(host, stagingDir, STAGING_MODE);
  await run({
    args: ["-x", "--no-same-owner", "--no-same-permissions", "-C", stagingDir],
    command: "tar",
    stdin: archive,
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  const tree = await readDeployTree(host, stagingDir);
  await requireValidShell(join(stagingDir, "controller"), tree.controller.keys(), run);
  await removePath(host, stagingDir);
  return tree;
}

/**
 * Before the installation started there were no such units: `classifyInstallation` stops otherwise. So
 * a later file is an earlier attempt's of this installation, and an older one is somebody else's.
 */
async function requireReplaceableUnits(
  host: InstallationHost,
  units: DeployTree["units"],
  installationStartedAt: Date,
): Promise<void> {
  for (const [name, bytes] of units) {
    const path = join(host.paths.systemdDir, name);
    const metadata = await unlessAbsent(() => host.fs.lstat(path));
    if (metadata === null) continue;
    if (metadata.isFile()) {
      if (metadata.mtimeMs >= installationStartedAt.getTime()) continue;
      if (bytes.equals(await host.fs.readFile(path))) continue;
    }
    throw new InstallerError(
      "OSINARA_INSTALL_UNIT_FOREIGN",
      `На сервере уже есть ${path}, и его создала не эта установка. Программа не заменяет чужие файлы`,
      { hint: `Если этот файл вам не нужен, удалите его командой rm ${path} и повторите ту же команду` },
    );
  }
}

/** `current` names this version only after its last file, so a part of it is never started. */
async function ensureControllerVersion(
  host: InstallationHost,
  directory: string,
  files: ReadonlyMap<string, Buffer>,
): Promise<void> {
  await ensureDirectory(host, directory, DIRECTORY_MODE);
  for (const name of await host.fs.readdir(directory)) {
    if (!files.has(name)) await removePath(host, join(directory, name));
  }
  for (const [name, bytes] of files) await ensureFile(host, join(directory, name), bytes, CONTROLLER_FILE_MODE);
}

/**
 * Repeating it is always safe. While the update timer may already run, the caller holds the deploy
 * lock. `installationStartedAt` is the start recorded in the state file.
 */
export async function ensureUpdaterFromImage(input: {
  readonly appImage: string;
  readonly host: InstallationHost;
  readonly installationStartedAt: Date;
  readonly releaseVersion: string;
  readonly run: HostCommandRunner;
}): Promise<void> {
  const { host, run } = input;
  try {
    const tree = await takeDeployTree(host, run, input.appImage);
    await requireReplaceableUnits(host, tree.units, input.installationStartedAt);

    const controllerRoot = pathOn(host, CONTROLLER_ROOT);
    const versionName = `v${input.releaseVersion}`;
    await ensureDirectory(host, pathOn(host, BIN_DIR), DIRECTORY_MODE);
    await ensureDirectory(host, controllerRoot, DIRECTORY_MODE);
    await ensureControllerVersion(host, join(controllerRoot, versionName), tree.controller);
    await ensureLink(host, join(controllerRoot, "current"), versionName);
    await ensureFile(host, pathOn(host, LAUNCHER_PATH), tree.controller.get(LAUNCHER_FILE)!, LAUNCHER_MODE);
    for (const [name, bytes] of tree.units) {
      await ensureFile(host, join(host.paths.systemdDir, name), bytes, UNIT_MODE);
    }
    // Repeated even when the files are right: a kill may have come between writing and this command.
    await systemctl(run, ["daemon-reload"]);
  } catch (error) {
    throw explainFailure("OSINARA_INSTALL_UPDATER_FAILED", "Не удалось установить программу обновлений", error);
  }
}

export async function enableUpdater(run: HostCommandRunner): Promise<void> {
  try {
    await systemctl(run, ["enable", "--now", UPDATER_TIMER]);
  } catch (error) {
    throw explainFailure(
      "OSINARA_INSTALL_UPDATER_ENABLE_FAILED", "Не удалось включить автоматические обновления Osinara", error,
    );
  }
}

/** Stops the update program and removes its units; units that start something else stay. */
export async function removeUpdater(host: InstallationHost, run: HostCommandRunner): Promise<void> {
  const own = (await findUpdaterUnits(host)).filter(({ runsOsinara }) => runsOsinara).map(({ path }) => path);
  const names = own.map((path) => basename(path));
  if (names.includes(UPDATER_TIMER)) await systemctl(run, ["disable", "--now", UPDATER_TIMER]);
  if (names.includes(UPDATER_SERVICE)) await systemctl(run, ["stop", UPDATER_SERVICE]);
  for (const path of own) await removePath(host, path);
  for (const path of updaterUnitPaths(host)) await removePath(host, `${path}${TEMPORARY_SUFFIX}`);
  await systemctl(run, ["daemon-reload"]);
}

export async function assertUpdaterActive(run: HostCommandRunner): Promise<void> {
  try {
    await run({ args: ["is-active", "--quiet", UPDATER_TIMER], command: "systemctl", timeoutMs: 30_000 });
  } catch (error) {
    throw new InstallerError(
      "OSINARA_DOCTOR_UPDATER_INACTIVE",
      "Автообновление выключено: новые версии Osinara не будут устанавливаться",
      { cause: technicalCause(error), hint: `Включите его командой systemctl enable --now ${UPDATER_TIMER}` },
    );
  }
}
