/**
 * Collecting facts about a server.
 *
 * Constructs covered:
 * - A healthy fresh server, folders that do not exist yet, Docker data moved to another disk.
 * - Facts that cannot be read stop the installation; another platform is refused before /proc is touched.
 * - `createHostFactsDeps` against the machine running the test, read-only.
 */
import { describe, expect, it, vi } from "vitest";

import type { HostCommandRunner } from "../contracts.js";
import type { FilesystemUsage, HostFiles } from "./host-files.js";
import type { HostFactsDeps } from "./host-facts.js";
import { collectHostFacts, createHostFactsDeps } from "./host-facts.js";

const MEMINFO = "MemTotal:        4015204 kB\nMemFree:          100000 kB\nSwapTotal:       2097148 kB\n";
const ROOT_DISK: FilesystemUsage = { device: 1, freeBytes: 30 * 1024 ** 3, totalBytes: 50 * 1024 ** 3 };

function server(changes: {
  readonly container?: string;
  readonly deps?: Partial<HostFactsDeps>;
  readonly disks?: Readonly<Record<string, FilesystemUsage>>;
  readonly texts?: Readonly<Record<string, string>>;
} = {}): HostFactsDeps {
  const disks: Readonly<Record<string, FilesystemUsage>> = changes.disks ?? { "/": ROOT_DISK };
  const texts: Readonly<Record<string, string>> = changes.texts ?? {
    "/etc/os-release": "ID=ubuntu\nVERSION_ID=\"24.04\"\nPRETTY_NAME=\"Ubuntu 24.04.3 LTS\"\n",
    "/proc/meminfo": MEMINFO,
  };
  const files: HostFiles = {
    filesystem: async (path) => disks[path] ?? null,
    isDirectory: async (path) => path === "/run/systemd/system",
    listDirectory: async () => null,
    readLink: async () => null,
    readText: async (path) => texts[path] ?? null,
  };
  return {
    architecture: "x64",
    cpuCount: 4,
    files,
    findMissingCommands: async () => [],
    glibcVersion: "2.39",
    isRoot: true,
    platform: "linux",
    run: async () => Buffer.from(`${changes.container ?? "none"}\n`),
    ...changes.deps,
  };
}

describe("collectHostFacts", () => {
  it("describes a fresh server", async () => {
    const facts = await collectHostFacts(server());

    expect(facts).toMatchObject({
      containerType: "none",
      memoryBytes: 4_015_204 * 1024,
      os: { id: "ubuntu", versionId: "24.04" },
      portListeners: [],
      swapBytes: 2_097_148 * 1024,
      systemdRunning: true,
    });
    // Neither folder exists before the installation, so both are measured on the root disk.
    expect(facts.imageDisk).toEqual({ ...ROOT_DISK, path: "/var/lib/docker" });
    expect(facts.applicationDisk).toEqual({ ...ROOT_DISK, path: "/opt" });
  });

  it("measures the disk where a running Docker keeps its images", async () => {
    const data: FilesystemUsage = { device: 2, freeBytes: 1, totalBytes: 2 };
    const facts = await collectHostFacts(server({ disks: { "/": ROOT_DISK, "/data": data } }), "/data/docker");

    expect(facts.imageDisk).toEqual({ ...data, path: "/data/docker" });
    expect(facts.applicationDisk.device).toBe(1);
  });

  it("leaves Docker to its own inspection and asks for openssl", async () => {
    const findMissingCommands = vi.fn<HostFactsDeps["findMissingCommands"]>(async () => ["jq"]);
    const facts = await collectHostFacts(server({ deps: { findMissingCommands } }));

    expect(facts.missingCommands).toEqual(["jq"]);
    const asked = findMissingCommands.mock.calls[0]![0];
    expect(asked).toContain("openssl");
    expect(asked).toContain("flock");
    expect(asked).not.toContain("docker");
  });

  it("does not guess the container type when the tool is absent", async () => {
    expect((await collectHostFacts(server({ container: "" }))).containerType).toBeNull();
  });

  it("falls back to the second os-release path and tolerates neither", async () => {
    const texts = { "/proc/meminfo": MEMINFO };

    expect((await collectHostFacts(server({ texts: { ...texts, "/usr/lib/os-release": "ID=debian\n" } }))).os?.id)
      .toBe("debian");
    expect((await collectHostFacts(server({ texts }))).os).toBeNull();
  });

  it("stops when the memory cannot be read", async () => {
    await expect(collectHostFacts(server({ texts: {} }))).rejects.toMatchObject({ code: "OSINARA_HOST_FACTS_UNREADABLE" });
  });

  it("refuses another platform without reading it", async () => {
    const run = vi.fn<HostCommandRunner>();

    await expect(collectHostFacts(server({ deps: { platform: "darwin", run } })))
      .rejects.toMatchObject({ code: "OSINARA_HOST_PLATFORM_UNSUPPORTED" });
    expect(run).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "linux")("reads the real files of this machine", async () => {
    const facts = await collectHostFacts(createHostFactsDeps(async () => Buffer.from("none\n")));

    expect(facts.memoryBytes).toBeGreaterThan(0);
    expect(facts.imageDisk.totalBytes).toBeGreaterThanOrEqual(facts.imageDisk.freeBytes);
    expect(facts.cpuCount).toBeGreaterThan(0);
  });
});
