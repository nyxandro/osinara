/**
 * Facts about the server, collected before the first question without changing anything.
 *
 * Exports:
 * - `HostFacts` / `collectHostFacts`: system, rights, memory, disk, tools and busy ports.
 * - `HostFactsDeps` / `createHostFactsDeps`: the boundary to the real server.
 * - `DEFAULT_DOCKER_DATA_ROOT`: where Docker keeps images unless told otherwise.
 *
 * Facts carry no judgement: `host-checks.ts` decides what stops the installation.
 */
import { cpus } from "node:os";
import { dirname } from "node:path";

import type { HostCommandRunner } from "../contracts.js";
import { InstallerError } from "../errors.js";
import { SAFE_HOST_PATH } from "../process-runner.js";
import { findMissingHostCommands, UPDATER_HOST_COMMANDS } from "../updater-installation.js";
import type { HostFiles } from "./host-files.js";
import { createHostFiles } from "./host-files.js";
import type { PortListener } from "./host-ports.js";
import { collectPortListeners, INSTALLER_PORTS } from "./host-ports.js";
import type { OsRelease } from "./os-release.js";
import { parseOsRelease } from "./os-release.js";

export const DEFAULT_DOCKER_DATA_ROOT = "/var/lib/docker";
const APPLICATION_ROOT = "/opt";
/** The second path is where os-release(5) sends readers when the first one is missing. */
const OS_RELEASE_PATHS = ["/etc/os-release", "/usr/lib/os-release"] as const;
/** systemd creates this directory only while it runs the system, see sd_booted(3). */
const SYSTEMD_RUNTIME_DIR = "/run/systemd/system";
const DETECTION_TIMEOUT_MS = 10_000;

export interface DiskFacts {
  readonly device: number;
  readonly freeBytes: number;
  /** The folder this disk was measured for; it may not exist yet. */
  readonly path: string;
  readonly totalBytes: number;
}

export interface HostFacts {
  readonly applicationDisk: DiskFacts;
  /** Node's name of the processor architecture, `x64` for the only supported one. */
  readonly architecture: string;
  /** `systemd-detect-virt --container`: `none`, `lxc`, `openvz`, `wsl`…; null when it cannot be told. */
  readonly containerType: string | null;
  readonly cpuCount: number;
  /** Null when the program runs on another C library (musl on Alpine). */
  readonly glibcVersion: string | null;
  readonly imageDisk: DiskFacts;
  readonly isRoot: boolean;
  readonly memoryBytes: number;
  readonly missingCommands: readonly string[];
  readonly os: OsRelease | null;
  readonly portListeners: readonly PortListener[];
  readonly swapBytes: number;
  readonly systemdRunning: boolean;
}

export interface HostFactsDeps {
  readonly architecture: string;
  readonly cpuCount: number;
  readonly files: HostFiles;
  readonly findMissingCommands: (commands: readonly string[]) => Promise<readonly string[]>;
  readonly glibcVersion: string | null;
  readonly isRoot: boolean;
  readonly platform: string;
  readonly run: HostCommandRunner;
}

/** Docker has its own inspection; openssl makes the certificate for an address without a domain. */
const REQUIRED_COMMANDS: readonly string[] = [
  ...UPDATER_HOST_COMMANDS.filter((command) => command !== "docker"),
  "openssl",
];

function unreadable(what: string): InstallerError {
  return new InstallerError(
    "OSINARA_HOST_FACTS_UNREADABLE",
    `Не удалось узнать о сервере главное: ${what}`,
    {
      hint: "Похоже, система на сервере урезана или повреждена. Поставьте чистую Ubuntu 24.04 и повторите установку",
    },
  );
}

/** Folders of a future installation are measured by their nearest existing parent. */
async function measureDisk(files: HostFiles, path: string): Promise<DiskFacts> {
  for (let current = path; ; current = dirname(current)) {
    const usage = await files.filesystem(current);
    if (usage !== null) return { ...usage, path };
    if (current === dirname(current)) throw unreadable(`сколько места на диске с папкой ${path}`);
  }
}

async function readMemory(files: HostFiles): Promise<{ memoryBytes: number; swapBytes: number }> {
  const text = (await files.readText("/proc/meminfo")) ?? "";
  const kilobytes = (field: string): number => {
    const value = new RegExp(`^${field}:\\s+(\\d+) kB$`, "mu").exec(text)?.[1];
    if (value === undefined) throw unreadable("сколько в нём памяти");
    return Number(value) * 1024;
  };
  return { memoryBytes: kilobytes("MemTotal"), swapBytes: kilobytes("SwapTotal") };
}

async function readOsRelease(files: HostFiles): Promise<OsRelease | null> {
  for (const path of OS_RELEASE_PATHS) {
    const text = await files.readText(path);
    if (text !== null) return parseOsRelease(text);
  }
  return null;
}

async function detectContainer(run: HostCommandRunner): Promise<string | null> {
  // The tool reports "none" with a failing exit code, and the runner drops the output of failures.
  const output = await run({
    args: ["-c", "systemd-detect-virt --container || true"],
    command: "sh",
    timeoutMs: DETECTION_TIMEOUT_MS,
  });
  return output.toString("utf8").trim() || null;
}

/** `dockerDataRoot` comes from a Docker that already runs; its owner may have moved it to another disk. */
export async function collectHostFacts(
  deps: HostFactsDeps,
  dockerDataRoot: string = DEFAULT_DOCKER_DATA_ROOT,
): Promise<HostFacts> {
  if (deps.platform !== "linux") {
    throw new InstallerError(
      "OSINARA_HOST_PLATFORM_UNSUPPORTED",
      "Osinara ставится только на сервер с Linux",
      { hint: "Возьмите сервер с Ubuntu 24.04, подключитесь к нему и запустите команду установки там" },
    );
  }
  const { files } = deps;
  const [memory, os, containerType, systemdRunning, imageDisk, applicationDisk, missingCommands, portListeners] =
    await Promise.all([
      readMemory(files),
      readOsRelease(files),
      detectContainer(deps.run),
      files.isDirectory(SYSTEMD_RUNTIME_DIR),
      measureDisk(files, dockerDataRoot),
      measureDisk(files, APPLICATION_ROOT),
      deps.findMissingCommands(REQUIRED_COMMANDS),
      collectPortListeners(files, Object.values(INSTALLER_PORTS)),
    ]);
  return {
    ...memory,
    applicationDisk,
    architecture: deps.architecture,
    containerType,
    cpuCount: deps.cpuCount,
    glibcVersion: deps.glibcVersion,
    imageDisk,
    isRoot: deps.isRoot,
    missingCommands,
    os,
    portListeners,
    systemdRunning,
  };
}

interface ReportHeader {
  readonly header?: { readonly glibcVersionRuntime?: string };
}

function runningGlibcVersion(): string | null {
  // Without this the report asks DNS for a name of every open connection; Node's typings lack the field.
  Object.assign(process.report, { excludeNetwork: true });
  return (process.report.getReport() as ReportHeader).header?.glibcVersionRuntime ?? null;
}

export function createHostFactsDeps(run: HostCommandRunner): HostFactsDeps {
  return {
    architecture: process.arch,
    cpuCount: cpus().length,
    files: createHostFiles(),
    findMissingCommands: (commands) => findMissingHostCommands(SAFE_HOST_PATH.split(":"), commands),
    glibcVersion: runningGlibcVersion(),
    isRoot: process.getuid?.() === 0,
    platform: process.platform,
    run,
  };
}
