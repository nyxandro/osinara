/**
 * Judging a server by its facts.
 *
 * Constructs covered:
 * - Every reason that stops the installation, asks for consent or only informs, by code and severity.
 * - Threshold borders of memory and disk; all remarks come together with the stopping ones first.
 * - The processor minimum follows the released compose file.
 */

import { describe, expect, it } from "vitest";

import type { HostFinding } from "./host-checks.js";
import { evaluateHost, gigabytes } from "./host-checks.js";
import type { DiskFacts, HostFacts } from "./host-facts.js";

const MEGABYTE = 1024 ** 2;
const GIGABYTE = 1024 ** 3;

const disk = (path: string, freeGigabytes: number, device = 1): DiskFacts =>
  ({ device, freeBytes: freeGigabytes * GIGABYTE, path, totalBytes: 50 * GIGABYTE });

const GOOD_SERVER: HostFacts = {
  applicationDisk: disk("/opt", 40),
  architecture: "x64",
  containerType: "none",
  cpuCount: 4,
  glibcVersion: "2.39",
  imageDisk: disk("/var/lib/docker", 40),
  isRoot: true,
  memoryBytes: 3_900 * MEGABYTE,
  missingCommands: [],
  os: { id: "ubuntu", idLike: ["debian"], prettyName: "Ubuntu 24.04.3 LTS", versionId: "24.04" },
  portListeners: [],
  swapBytes: 0,
  systemdRunning: true,
};

const judge = (changes: Partial<HostFacts>): HostFinding[] => evaluateHost({ ...GOOD_SERVER, ...changes });
const verdicts = (changes: Partial<HostFacts>): string[] =>
  judge(changes).map((finding) => `${finding.severity} ${finding.code}`);

describe("evaluateHost", () => {
  it("has nothing to say about a suitable server", () => {
    expect(judge({})).toEqual([]);
  });

  it.each<[string, Partial<HostFacts>, string]>([
    ["no root rights", { isRoot: false }, "block OSINARA_HOST_ROOT_REQUIRED"],
    ["ARM", { architecture: "arm64" }, "block OSINARA_HOST_ARCHITECTURE_UNSUPPORTED"],
    ["musl", { glibcVersion: null }, "block OSINARA_HOST_LIBC_UNSUPPORTED"],
    ["no systemd", { systemdRunning: false }, "block OSINARA_HOST_SYSTEMD_REQUIRED"],
    ["OpenVZ", { containerType: "openvz" }, "block OSINARA_HOST_VIRTUALIZATION_UNSUPPORTED"],
    ["WSL", { containerType: "wsl" }, "block OSINARA_HOST_VIRTUALIZATION_UNSUPPORTED"],
    ["LXC", { containerType: "lxc" }, "confirm OSINARA_HOST_INSIDE_CONTAINER"],
    ["a Docker container", { containerType: "docker" }, "confirm OSINARA_HOST_INSIDE_CONTAINER"],
    ["one processor", { cpuCount: 1 }, "notice OSINARA_HOST_CPU_LOW"],
  ])("judges %s", (_, changes, verdict) => {
    expect(verdicts(changes)).toEqual([verdict]);
  });

  it.each<[number, number, string[]]>([
    [1_899, 0, ["block OSINARA_HOST_MEMORY_INSUFFICIENT"]],
    [900, 999, ["block OSINARA_HOST_MEMORY_INSUFFICIENT"]],
    [1_900, 0, ["confirm OSINARA_HOST_MEMORY_LOW"]],
    [1_960, 1_539, ["confirm OSINARA_HOST_MEMORY_LOW"]],
    [1_960, 1_540, ["notice OSINARA_HOST_MEMORY_BELOW_RECOMMENDED"]],
    [3_499, 4_096, ["notice OSINARA_HOST_MEMORY_BELOW_RECOMMENDED"]],
    [3_500, 0, []],
  ])("judges %i MB of memory with %i MB of swap", (memory, swap, expected) => {
    expect(verdicts({ memoryBytes: memory * MEGABYTE, swapBytes: swap * MEGABYTE })).toEqual(expected);
  });

  it("offers swap that really lifts the server over the comfortable amount", () => {
    for (const memory of [500, 1_000, 1_960, 3_400]) {
      const [finding] = judge({ memoryBytes: memory * MEGABYTE });
      const added = Number(/fallocate -l (\d+)G/u.exec(finding!.hint)?.[1]);
      expect(verdicts({ memoryBytes: memory * MEGABYTE, swapBytes: added * GIGABYTE }))
        .toEqual(["notice OSINARA_HOST_MEMORY_BELOW_RECOMMENDED"]);
    }
  });

  it.each<[number, string[]]>([
    [9.9, ["block OSINARA_HOST_DISK_INSUFFICIENT"]],
    [10, ["confirm OSINARA_HOST_DISK_LOW"]],
    [19.9, ["confirm OSINARA_HOST_DISK_LOW"]],
    [20, []],
  ])("judges %d GB of free disk", (free, expected) => {
    // One disk holds both folders, so there is one remark about it.
    expect(verdicts({ applicationDisk: disk("/opt", free), imageDisk: disk("/var/lib/docker", free) })).toEqual(expected);
  });

  it("lets an interrupted installation go on over the disk its own images took", () => {
    const facts = { ...GOOD_SERVER, cpuCount: 1, imageDisk: disk("/var/lib/docker", 4) };

    expect(evaluateHost(facts, "continued").map((finding) => finding.code)).toEqual(["OSINARA_HOST_CPU_LOW"]);
  });

  it("looks at a separate disk for the safety copies", () => {
    expect(verdicts({ applicationDisk: disk("/opt", 9, 2) })).toEqual(["confirm OSINARA_HOST_COPIES_DISK_LOW"]);
    expect(verdicts({ applicationDisk: disk("/opt", 10, 2) })).toEqual([]);
  });

  it("lets the installer add missing programs where it can use apt", () => {
    const [finding] = judge({ missingCommands: ["flock", "jq"] });

    expect(finding).toMatchObject({
      code: "OSINARA_HOST_COMMANDS_MISSING", missingCommands: ["flock", "jq"], severity: "confirm",
    });
  });

  it("stops for missing programs where it cannot, and says how to get them", () => {
    const alma = { id: "almalinux", idLike: ["rhel"], prettyName: "AlmaLinux 10", versionId: "10" };
    const mint = { id: "linuxmint", idLike: ["ubuntu", "debian"], prettyName: "Linux Mint 22", versionId: "22" };

    expect(judge({ missingCommands: ["jq"], os: alma })[0]).toMatchObject({ severity: "block" });
    const [finding] = judge({ missingCommands: ["flock", "jq"], os: mint });
    expect(finding?.severity).toBe("block");
    expect(finding?.hint).toContain("apt-get install -y jq util-linux");
  });

  it("does not count the command of an absent systemd as a second trouble", () => {
    expect(verdicts({ missingCommands: ["systemctl"], systemdRunning: false }))
      .toEqual(["block OSINARA_HOST_SYSTEMD_REQUIRED"]);
  });

  it("reports everything at once, stopping remarks first", () => {
    const severities = judge({
      containerType: "lxc",
      imageDisk: disk("/var/lib/docker", 5),
      isRoot: false,
      memoryBytes: 2_000 * MEGABYTE,
      swapBytes: 2_000 * MEGABYTE,
    }).map((finding) => finding.severity);

    expect(severities).toEqual(["block", "block", "confirm", "notice"]);
  });
});

describe("gigabytes", () => {
  it("rounds to what a hosting plan shows", () => {
    expect(gigabytes(8.44 * GIGABYTE)).toBe("8,4 ГБ");
    expect(gigabytes(20 * GIGABYTE)).toBe("20 ГБ");
  });
});
