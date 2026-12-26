/**
 * Which Docker the server has and whether Osinara can live on it. Changes nothing.
 *
 * Exports:
 * - `DockerStatus` / `UnsuitableDocker`: ready, absent, stopped, or unsuitable with the reason.
 * - `inspectDocker`: looks at programs, versions and resource control, in that order.
 * - `isVersionAtLeast`: compares dotted versions, ignoring distribution suffixes.
 * - `MINIMUM_ENGINE_VERSION` / `MINIMUM_COMPOSE_VERSION`.
 */
import type { HostCommandRunner } from "../contracts.js";
import { InstallerError } from "../errors.js";
import { HostCommandError } from "../process-runner.js";
import { technicalCause } from "./command-failure.js";
import type { SetupHost } from "./setup-host.js";
import { findOnHostPath } from "./setup-host.js";

/** cgroup v2 works since 20.10; the higher floor is the one Coolify's installer settled on in the field. */
export const MINIMUM_ENGINE_VERSION = "24.0.0";
/** The first Compose that knows `up --wait-timeout`, which starts the release. */
export const MINIMUM_COMPOSE_VERSION = "2.17.0";

const COMMAND_TIMEOUT_MS = 30_000;
/** Outside the host command path, so a snap Docker looks absent unless asked for by name. */
const SNAP_DOCKER_PATHS = ["/snap/bin/docker", "/var/lib/snapd/snap/bin/docker"] as const;
const SNAP_DATA_PREFIX = "/var/snap/";

export type UnsuitableDocker = { readonly kind: "unsuitable" } & (
  | { readonly reason: "cgroup"; readonly cgroupDriver: string; readonly cgroupVersion: string; readonly engineVersion: string }
  | { readonly reason: "compose-missing"; readonly cause: HostCommandError; readonly engineVersion: string }
  | { readonly reason: "compose-too-old"; readonly composeVersion: string; readonly engineVersion: string }
  | { readonly reason: "engine-too-old"; readonly engineVersion: string }
  | { readonly reason: "podman"; readonly version: string }
  | { readonly reason: "snap" }
);

export type DockerStatus =
  | { readonly kind: "absent" }
  | {
      readonly kind: "ready";
      readonly composeVersion: string;
      /** Where images are kept; decides which disk has to have room. */
      readonly dataRoot: string;
      readonly engineVersion: string;
    }
  /** Installed, but the service does not answer; `cause` is for the log. */
  | { readonly kind: "stopped"; readonly cause: HostCommandError }
  | UnsuitableDocker;

export interface DockerInspectionDeps {
  readonly host: Pick<SetupHost, "isExecutable">;
  readonly run: HostCommandRunner;
}

function versionNumbers(version: string): readonly number[] | null {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/u.exec(version);
  return match ? match.slice(1).map((part) => Number(part ?? 0)) : null;
}

/** A version without numbers ("dev") never satisfies a minimum. */
export function isVersionAtLeast(version: string, minimum: string): boolean {
  const actual = versionNumbers(version);
  const required = versionNumbers(minimum);
  if (actual === null || required === null) return false;
  const difference = actual.map((part, index) => part - required[index]!).find((step) => step !== 0);
  return difference === undefined || difference > 0;
}

async function snapDockerExists(host: DockerInspectionDeps["host"]): Promise<boolean> {
  for (const path of SNAP_DOCKER_PATHS) {
    if (await host.isExecutable(path)) return true;
  }
  return false;
}

function inspectionFailed(cause: unknown): InstallerError {
  return new InstallerError(
    "OSINARA_DOCKER_INSPECTION_FAILED",
    "Docker на сервере есть, но не отвечает на вопросы о себе",
    { cause: technicalCause(cause), hint: "Проверьте, что команда docker info выполняется без ошибок, и повторите установку" },
  );
}

export async function inspectDocker({ host, run }: DockerInspectionDeps): Promise<DockerStatus> {
  /** A refusal of the command is an answer; anything else, such as a cancelled installation, is thrown. */
  const ask = async (args: readonly string[]): Promise<HostCommandError | string> => {
    try {
      return (await run({ args, command: "docker", timeoutMs: COMMAND_TIMEOUT_MS })).toString("utf8").trim();
    } catch (error) {
      if (error instanceof HostCommandError) return error;
      throw error;
    }
  };
  const withoutEngine = async (): Promise<DockerStatus> =>
    await snapDockerExists(host) ? { kind: "unsuitable", reason: "snap" } : { kind: "absent" };

  if (!await findOnHostPath(host, "docker")) return await withoutEngine();

  const client = await ask(["--version"]);
  if (typeof client !== "string") throw inspectionFailed(client);
  // podman-docker installs a `docker` command that runs podman and answers most questions for it.
  if (/podman/iu.test(client)) {
    return { kind: "unsuitable", reason: "podman", version: /\d\S*/u.exec(client)?.[0] ?? client };
  }

  // `docker info --format` may exit successfully without a server; `docker version` does not.
  const engineVersion = await ask(["version", "--format", "{{.Server.Version}}"]);
  if (typeof engineVersion !== "string") {
    // Debian packages the client separately: the command alone does not mean Docker is installed.
    return await findOnHostPath(host, "dockerd")
      ? { cause: engineVersion, kind: "stopped" }
      : await withoutEngine();
  }

  const info = await ask(["info", "--format", "{{.CgroupDriver}}|{{.CgroupVersion}}|{{.DockerRootDir}}"]);
  if (typeof info !== "string") throw inspectionFailed(info);
  const [, cgroupDriver, cgroupVersion, dataRoot] = /^([^|]+)\|([^|]+)\|(\/.+)$/u.exec(info) ?? [];
  if (cgroupDriver === undefined || cgroupVersion === undefined || dataRoot === undefined) {
    throw inspectionFailed(new Error(`unexpected docker info answer: ${info}`));
  }

  if (dataRoot.startsWith(SNAP_DATA_PREFIX)) return { kind: "unsuitable", reason: "snap" };
  if (!isVersionAtLeast(engineVersion, MINIMUM_ENGINE_VERSION)) {
    return { engineVersion, kind: "unsuitable", reason: "engine-too-old" };
  }
  // `cgroup_parent: osinara.slice` of the release exists only under this pair.
  if (cgroupDriver !== "systemd" || cgroupVersion !== "2") {
    return { cgroupDriver, cgroupVersion, engineVersion, kind: "unsuitable", reason: "cgroup" };
  }

  const composeVersion = await ask(["compose", "version", "--short"]);
  if (typeof composeVersion !== "string") {
    return { cause: composeVersion, engineVersion, kind: "unsuitable", reason: "compose-missing" };
  }
  if (!isVersionAtLeast(composeVersion, MINIMUM_COMPOSE_VERSION)) {
    return { composeVersion, engineVersion, kind: "unsuitable", reason: "compose-too-old" };
  }
  return { composeVersion, dataRoot, engineVersion, kind: "ready" };
}
