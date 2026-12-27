/**
 * Installing Docker.
 *
 * Constructs covered:
 * - The documented steps on every supported system, with the shipped key and apt's signature check.
 * - The mirror: when Docker's server is silent, when it breaks off later, when both are dead.
 * - The owner's server stays as it was: nothing removed, upgraded or restarted, older descriptions of
 *   the repository are set aside and come back after a failure.
 * - Waiting for the service, and a service that never starts.
 */
import { describe, expect, it } from "vitest";

import type { OsRelease } from "../preflight/os-release.js";
import { AptError } from "./apt-errors.js";
import type { DockerInstallResult } from "./docker-install.js";
import { installDockerPackages, installHostPackages, startDocker } from "./docker-install.js";
import { DOCKER_SIGNING_KEY } from "./docker-signing-key.js";
import type { CommandInput, TestHost } from "./setup-host.test-support.js";
import { commandFailure, commandTimeout, createTestHost, createTestLog } from "./setup-host.test-support.js";

const SOURCE_PATH = "/etc/apt/sources.list.d/docker.sources";
const KEY_PATH = "/etc/apt/keyrings/docker.asc";
const MAIN = "https://download.docker.com/linux";
const MIRROR = "https://mirror.yandex.ru/mirrors/download.docker.com/linux";
const SIGNED_INDEX = "-----BEGIN PGP SIGNED MESSAGE-----\n…\n-----END PGP SIGNATURE-----\n";
const DAEMON_DOWN = commandFailure("docker", "Cannot connect to the Docker daemon", 1);

const system = (id: string, versionId: string): OsRelease => ({ id, idLike: [], prettyName: id, versionId });
const NOBLE = system("ubuntu", "24.04");

interface Scenario {
  /** Failure of a command, or null to let it succeed. */
  readonly fail?: (command: string, host: TestHost) => Error | null;
  readonly files?: Readonly<Record<string, string>>;
  readonly os?: OsRelease | null;
  /** Answers of the package servers by address. */
  readonly server?: (url: string) => Response;
  /** How many times the service does not answer after its start. */
  readonly silentPolls?: number;
}

function scenario({ fail, files, os = NOBLE, server, silentPolls = 0 }: Scenario = {}): {
  readonly commands: string[];
  readonly details: string[];
  readonly events: string[];
  readonly host: TestHost;
  readonly install: () => Promise<DockerInstallResult>;
  readonly start: () => ReturnType<typeof startDocker>;
} {
  const commands: string[] = [];
  const details: string[] = [];
  const host = createTestHost({ executables: ["/usr/bin/docker", "/usr/bin/dockerd", "/usr/bin/dpkg"], ...(files ? { files } : {}) });
  const log = createTestLog();
  let polls = 0;
  const run = async ({ args, command }: CommandInput): Promise<Buffer> => {
    const line = [command, ...args].join(" ");
    commands.push(line);
    const failure = fail?.(line, host) ?? null;
    if (failure) throw failure;
    if (command !== "docker") return Buffer.alloc(0);
    if (args[0] === "--version") return Buffer.from("Docker version 29.10.2, build 88096ef");
    if (args[0] === "version") {
      polls += 1;
      if (polls <= silentPolls) throw DAEMON_DOWN;
      return Buffer.from("29.10.2");
    }
    return Buffer.from(args[0] === "info" ? "systemd|2|/var/lib/docker" : "5.8.1");
  };
  const deps = { host, log, run, step: { update: (detail: string) => void details.push(detail) } };
  return {
    commands,
    details,
    events: log.events,
    host,
    install: () => installDockerPackages({
      ...deps,
      extraPackages: ["jq"],
      fetch: async (input) => server?.(String(input)) ?? new Response(SIGNED_INDEX),
      osRelease: os,
    }),
    start: () => startDocker(deps),
  };
}

const isDockerDownload = (command: string): boolean =>
  command.includes("--download-only") && command.includes("docker-ce");
const unreachable = commandFailure("apt-get", `E: Failed to fetch ${MAIN}/ubuntu/dists/noble/pool/docker-ce.deb  Connection timed out`);

describe("installDockerPackages", () => {
  it.each([
    [system("ubuntu", "22.04"), "ubuntu", "jammy"],
    [NOBLE, "ubuntu", "noble"],
    [system("ubuntu", "26.04"), "ubuntu", "resolute"],
    [system("debian", "12"), "debian", "bookworm"],
    [system("debian", "13"), "debian", "trixie"],
  ])("sets up Docker's repository on $id $versionId", async (os, distribution, suite) => {
    const { host, install } = scenario({ os });

    await expect(install()).resolves.toMatchObject({ docker: { kind: "ready" }, kind: "installed", source: "docker" });
    expect(host.files.get(KEY_PATH)).toBe(DOCKER_SIGNING_KEY);
    const source = host.files.get(SOURCE_PATH);
    expect(source).toContain(`URIs: ${MAIN}/${distribution}\n`);
    expect(source).toContain(`Suites: ${suite}\n`);
    expect(source).toContain(`Signed-By: ${KEY_PATH}\n`);
  });

  it.each([null, system("almalinux", "10"), system("ubuntu", "20.04"), system("linuxmint", "22")])(
    "changes nothing on an unsupported system",
    async (os) => {
      const { commands, host, install } = scenario({ os });

      await expect(install()).resolves.toMatchObject({ kind: "unsupported-system" });
      expect(commands).toEqual([]);
      expect(host.files.size).toBe(0);
    },
  );

  it("downloads before it installs and starts the service last", async () => {
    const { commands, install } = scenario();
    await install();

    const index = (part: string): number => commands.findIndex((command) => command.includes(part));
    const steps = [index("dpkg"), index("ca-certificates jq"), index(SOURCE_PATH), index("--download-only"), index("systemctl enable --now docker")];
    expect(steps.every((step) => step >= 0)).toBe(true);
    expect(steps).toEqual([...steps].sort((left, right) => left - right));
  });

  it("takes the packages from the mirror when Docker's server is silent, and says so", async () => {
    const { details, events, host, install } = scenario({
      server: (url) => {
        if (url.startsWith(MAIN)) throw new TypeError("fetch failed");
        return new Response(SIGNED_INDEX);
      },
    });

    await expect(install()).resolves.toMatchObject({ kind: "installed", source: "yandex-mirror" });
    expect(host.files.get(SOURCE_PATH)).toContain(`URIs: ${MIRROR}/ubuntu\n`);
    expect(host.files.get(KEY_PATH)).toBe(DOCKER_SIGNING_KEY);
    expect(details.some((detail) => detail.includes("зеркала Яндекса"))).toBe(true);
    expect(events).toContain("DOCKER_SOURCE_UNREACHABLE");
  });

  it.each([
    ["refuses", () => new Response("Forbidden", { status: 403 })],
    ["answers with a stub page", () => new Response("<html>blocked</html>")],
  ])("does not trust a server that %s", async (_, answer) => {
    const { install } = scenario({ server: (url) => (url.startsWith(MAIN) ? answer() : new Response(SIGNED_INDEX)) });

    await expect(install()).resolves.toMatchObject({ source: "yandex-mirror" });
  });

  it.each([
    ["breaks off", unreachable],
    ["never ends", commandTimeout("apt-get")],
  ])("moves to the mirror when the large download %s", async (_, failure) => {
    const { host, install } = scenario({
      fail: (command, current) =>
        (isDockerDownload(command) && current.files.get(SOURCE_PATH)?.includes(MAIN) ? failure : null),
    });

    await expect(install()).resolves.toMatchObject({ source: "yandex-mirror" });
    expect(host.files.get(SOURCE_PATH)).toContain(MIRROR);
  });

  it("fails with both causes when neither server delivers, leaving apt as it was", async () => {
    const files = { "/etc/apt/sources.list.d/docker.list": `deb [signed-by=/etc/apt/keyrings/docker.gpg] ${MAIN}/ubuntu noble stable\n` };
    const { commands, host, install } = scenario({
      files,
      server: () => { throw new TypeError("fetch failed"); },
    });

    await expect(install()).rejects.toMatchObject({ code: "OSINARA_DOCKER_SOURCES_UNREACHABLE" });
    expect(Object.fromEntries(host.files)).toEqual(files);
    expect(commands.some((command) => command.includes("docker-ce"))).toBe(false);
  });

  it("does not look for another source when the signature is wrong", async () => {
    const forged = commandFailure("apt-get", `E: The repository '${MAIN}/ubuntu noble InRelease' is not signed.`);
    const { host, install } = scenario({ fail: (command) => (command.includes(SOURCE_PATH) ? forged : null) });

    await expect(install()).rejects.toMatchObject({ code: "OSINARA_APT_SIGNATURE_INVALID" });
    expect(host.files.has(SOURCE_PATH)).toBe(false);
  });

  it("sets aside an older description of the repository and leaves the others", async () => {
    const old = `deb [signed-by=/etc/apt/keyrings/docker.gpg] ${MAIN}/ubuntu noble stable\n`;
    const { events, host, install } = scenario({
      files: {
        "/etc/apt/sources.list.d/docker.list": old,
        "/etc/apt/sources.list.d/notes.list": `# deb ${MAIN}/ubuntu noble stable\n`,
        "/etc/apt/sources.list.d/ubuntu.sources": "URIs: http://archive.ubuntu.com/ubuntu\n",
      },
    });
    await install();

    expect(host.files.has("/etc/apt/sources.list.d/docker.list")).toBe(false);
    expect(host.files.get("/etc/apt/sources.list.d/docker.list.disabled")).toBe(old);
    expect(host.files.has("/etc/apt/sources.list.d/notes.list")).toBe(true);
    expect(host.files.has("/etc/apt/sources.list.d/ubuntu.sources")).toBe(true);
    expect(events).toContain("DOCKER_SOURCE_SET_ASIDE");
  });

  it("does not edit the main list of sources", async () => {
    const files = { "/etc/apt/sources.list": `deb ${MAIN}/ubuntu noble stable\n` };
    const { commands, host, install } = scenario({ files });

    await expect(install()).rejects.toMatchObject({ code: "OSINARA_DOCKER_REPOSITORY_CONFLICT" });
    expect(commands).toEqual([]);
    expect(Object.fromEntries(host.files)).toEqual(files);
  });

  it("keeps the repository when Docker is already partly installed", async () => {
    const broken = commandFailure("apt-get", "E: Sub-process /usr/bin/dpkg returned an error code (1)");
    const { host, install } = scenario({
      fail: (command) => (command.includes("docker-ce") && !isDockerDownload(command) ? broken : null),
    });

    await expect(install()).rejects.toBeInstanceOf(AptError);
    // Without it a Docker finished later by hand would never receive updates.
    expect(host.files.has(SOURCE_PATH)).toBe(true);
  });

  it("never removes, upgrades or restarts anything and never writes Docker's settings", async () => {
    const { commands, host, install } = scenario();
    await install();

    expect(commands.filter((command) => /\b(?:remove|purge|autoremove|upgrade|dist-upgrade|restart|stop|kill)\b/u
      .test(command.replaceAll(/--no-(?:remove|upgrade)/gu, "")))).toEqual([]);
    expect([...host.files.keys()].sort()).toEqual([KEY_PATH, SOURCE_PATH]);
  });
});

describe("startDocker", () => {
  it("waits until the service answers", async () => {
    const { host, start } = scenario({ silentPolls: 5 });

    await expect(start()).resolves.toMatchObject({ kind: "ready" });
    expect(host.now()).toBeGreaterThan(0);
  });

  it("gives up after a minute and leaves the service's own words in the log", async () => {
    const { commands, events, host, start } = scenario({ silentPolls: Number.POSITIVE_INFINITY });

    await expect(start()).rejects.toMatchObject({ code: "OSINARA_DOCKER_NOT_STARTED" });
    expect(host.now()).toBeGreaterThanOrEqual(60_000);
    expect(commands.at(-1)).toContain("journalctl -u docker");
    expect(events).toEqual(["DOCKER_NOT_STARTED"]);
  });

  it("first finishes an installation of Docker that was cut off", async () => {
    const { commands, start } = scenario();
    await start();

    expect(commands[0]).toMatch(/^dpkg .*--configure -a$/u);
    expect(commands[1]).toBe("systemctl enable --now docker");
  });

  it("explains a service that systemd could not start", async () => {
    const { start } = scenario({
      fail: (command) => (command.startsWith("systemctl")
        ? commandFailure("systemctl", "Job for docker.service failed because the control process exited with error code.", 1)
        : null),
    });

    await expect(start()).rejects.toMatchObject({ code: "OSINARA_DOCKER_NOT_STARTED" });
  });
});

describe("installHostPackages", () => {
  it("installs only the missing programs and leaves Docker alone", async () => {
    const commands: string[] = [];
    await installHostPackages({
      host: createTestHost(),
      log: createTestLog(),
      packages: ["jq", "util-linux"],
      run: async ({ args, command }) => {
        commands.push([command, ...args].join(" "));
        return Buffer.alloc(0);
      },
      step: { update: () => undefined },
    });

    expect(commands).toHaveLength(3);
    expect(commands[2]).toMatch(/install .* jq util-linux$/u);
    expect(commands.join()).not.toContain("docker");
  });
});
