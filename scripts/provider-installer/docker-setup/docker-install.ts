/**
 * Installing Docker and missing programs on the owner's server, after the owner agreed.
 *
 * Exports:
 * - `installDockerPackages`: Docker's documented apt steps on supported Ubuntu and Debian, checked with
 *   the signing key shipped with the installer.
 * - `installHostPackages`: only the missing programs, when a suitable Docker is already there.
 * - `startDocker`: turns on a Docker that is installed but stands still, and waits until it answers.
 * - `MANUAL_DOCKER_COMMAND`: Docker's own script, for systems this installer does not handle.
 *
 * Key constructs:
 * - A source that does not answer is replaced by the next one: the step says so, the result names it.
 * - Nothing existing is upgraded, removed or restarted, and `daemon.json` is never written: other
 *   programs of the owner may depend on them.
 */
import type { HostCommandRunner, InstallLog, StepHandle } from "../contracts.js";
import { InstallerError } from "../errors.js";
import { HostCommandError } from "../process-runner.js";
import type { OsRelease } from "../preflight/os-release.js";
import type { AptClient } from "./apt.js";
import { createAptClient } from "./apt.js";
import type { AptFailureKind } from "./apt-errors.js";
import { AptError } from "./apt-errors.js";
import { failureText, technicalCause } from "./command-failure.js";
import type { DockerPackageSource } from "./docker-repository.js";
import {
  DOCKER_PACKAGE_SOURCES,
  DOCKER_SOURCE_PATH,
  probePackageSource,
  removeDockerSource,
  setAsideDockerSources,
  writeDockerSource,
} from "./docker-repository.js";
import type { DockerStatus } from "./docker-status.js";
import { inspectDocker } from "./docker-status.js";
import type { SetupHost } from "./setup-host.js";
import { findOnHostPath } from "./setup-host.js";
import type { AptTarget } from "./supported-distros.js";
import { aptTarget } from "./supported-distros.js";

export const MANUAL_DOCKER_COMMAND = "curl -fsSL https://get.docker.com | sh";

const DOCKER_PACKAGES = [
  "docker-ce", "docker-ce-cli", "containerd.io", "docker-buildx-plugin", "docker-compose-plugin",
] as const;
/** apt checks the HTTPS of Docker's server with it; minimal Debian images come without it. */
const BASE_PACKAGES = ["ca-certificates"] as const;
/** The index is 48 KB, so a slower answer promises hours for 95 MB of packages. */
const SOURCE_PROBE_TIMEOUT_MS = 20_000;
const SILENT_SOURCE_KINDS: readonly AptFailureKind[] = ["timed-out", "unreachable"];
const SERVICE_COMMAND_TIMEOUT_MS = 2 * 60 * 1_000;
const DAEMON_WAIT_MS = 60_000;
const DAEMON_POLL_MS = 2_000;
const JOURNAL_LINES = "30";

export interface DockerSetupDeps {
  readonly host: SetupHost;
  readonly log: InstallLog;
  readonly run: HostCommandRunner;
  readonly step: StepHandle;
}

export interface DockerInstallInput extends DockerSetupDeps {
  /** Packages of missing programs, from `packagesForCommands`. */
  readonly extraPackages: readonly string[];
  readonly fetch: typeof fetch;
  readonly osRelease: OsRelease | null;
}

export type DockerInstallResult =
  | { readonly kind: "installed"; readonly docker: DockerStatus; readonly source: DockerPackageSource["id"] }
  | { readonly kind: "unsupported-system"; readonly manualCommand: string };

export async function installDockerPackages(input: DockerInstallInput): Promise<DockerInstallResult> {
  const { extraPackages, host, log, osRelease } = input;
  const target = aptTarget(osRelease);
  if (target === null) return { kind: "unsupported-system", manualCommand: MANUAL_DOCKER_COMMAND };

  const apt = createAptClient(input);
  const restoreSources = await setAsideDockerSources(host, log);
  let source: DockerPackageSource;
  try {
    await apt.waitForFirstBoot();
    await apt.finishInterrupted();
    await apt.refreshLists("обновляем список программ");
    await apt.install([...BASE_PACKAGES, ...extraPackages], "ставим вспомогательные программы");
    source = await fetchPackages(input, apt, target);
  } catch (error) {
    // Nothing of Docker is installed yet, and apt must not keep a repository that broke this attempt.
    await removeDockerSource(host);
    await restoreSources();
    throw error;
  }
  await apt.install(DOCKER_PACKAGES, "ставим Docker");
  return { docker: await launchService(input), kind: "installed", source: source.id };
}

/** Leaves apt set to the first source that delivered every package, with the packages downloaded. */
async function fetchPackages(
  { fetch, host, log, step }: DockerInstallInput,
  apt: AptClient,
  target: AptTarget,
): Promise<DockerPackageSource> {
  const failures: string[] = [];
  for (const source of DOCKER_PACKAGE_SOURCES) {
    const from = source.id === "docker" ? "" : " с зеркала Яндекса: сервер Docker не отвечает, подпись Docker проверяется";
    step.update(`проверяем, откуда скачивать Docker${from}`);
    try {
      await probePackageSource(source, target, { fetch, timeoutMs: SOURCE_PROBE_TIMEOUT_MS });
    } catch (error) {
      log.write("DOCKER_SOURCE_UNREACHABLE", { error, source: source.id });
      failures.push(failureText(error));
      continue;
    }
    await writeDockerSource(host, source, target);
    try {
      await apt.refreshLists(`получаем список пакетов Docker${from}`, DOCKER_SOURCE_PATH);
      await apt.download(DOCKER_PACKAGES, `скачиваем Docker, около 95 МБ${from}`);
      return source;
    } catch (error) {
      // Only silence is a reason to ask elsewhere; a wrong signature or a conflict would come back.
      if (!(error instanceof AptError) || !SILENT_SOURCE_KINDS.includes(error.kind)) throw error;
      failures.push(failureText(error));
    }
  }
  throw new InstallerError(
    "OSINARA_DOCKER_SOURCES_UNREACHABLE",
    "Не удалось скачать Docker: не отвечают ни сервер Docker, ни зеркало Яндекса",
    {
      cause: new Error(failures.join("\n")),
      hint: "Проверьте, что у сервера есть выход в интернет, и повторите установку",
    },
  );
}

/** For systems where `aptTarget` is known; elsewhere the check before installation stops earlier. */
export async function installHostPackages(
  deps: DockerSetupDeps & { readonly packages: readonly string[] },
): Promise<void> {
  const apt = createAptClient(deps);
  await apt.waitForFirstBoot();
  await apt.finishInterrupted();
  await apt.refreshLists("обновляем список программ");
  await apt.install(deps.packages, `ставим ${deps.packages.join(", ")}`);
}

/** A Docker that stands still may be one whose installation was cut off, so that is finished first. */
export async function startDocker(deps: DockerSetupDeps): Promise<DockerStatus> {
  if (await findOnHostPath(deps.host, "dpkg")) await createAptClient(deps).finishInterrupted();
  return await launchService(deps);
}

async function launchService({ host, log, run, step }: DockerSetupDeps): Promise<DockerStatus> {
  step.update("запускаем Docker");
  try {
    await run({ args: ["enable", "--now", "docker"], command: "systemctl", timeoutMs: SERVICE_COMMAND_TIMEOUT_MS });
  } catch (error) {
    if (!(error instanceof HostCommandError)) throw error;
    throw await notStarted(run, log, error);
  }
  const deadline = host.now() + DAEMON_WAIT_MS;
  for (;;) {
    const docker = await inspectDocker({ host, run });
    if (docker.kind !== "stopped") return docker;
    if (host.now() >= deadline) throw await notStarted(run, log, docker.cause);
    await host.sleep(DAEMON_POLL_MS);
  }
}

async function notStarted(run: HostCommandRunner, log: InstallLog, cause: HostCommandError): Promise<InstallerError> {
  try {
    const journal = await run({
      args: ["-u", "docker", "-n", JOURNAL_LINES, "--no-pager", "-o", "cat"],
      command: "journalctl",
      timeoutMs: SERVICE_COMMAND_TIMEOUT_MS,
    });
    log.write("DOCKER_NOT_STARTED", { cause, journal: journal.toString("utf8") });
  } catch (error) {
    if (!(error instanceof HostCommandError)) throw error;
    log.write("DOCKER_NOT_STARTED", { cause, journalError: error });
  }
  return new InstallerError(
    "OSINARA_DOCKER_NOT_STARTED",
    "Docker установлен, но не запускается",
    {
      cause: technicalCause(cause),
      hint: "Причину покажет команда journalctl -u docker -n 50 --no-pager. На серверах-контейнерах (OpenVZ, LXC) Docker часто не работает совсем, тогда нужен сервер с виртуализацией KVM. Если сервер обычный, перезагрузите его и повторите установку",
    },
  );
}
