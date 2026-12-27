/**
 * Recognising the Docker a server already has.
 *
 * Constructs covered:
 * - Every status of `inspectDocker`, with answers in the form the real programs give them.
 * - `isVersionAtLeast`: real version strings; property: agrees with comparing the numbers one by one.
 * - `describeUnsuitableDocker`: every reason stops the installation under its own code.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { HostCommandRunner } from "../contracts.js";
import { InstallerError } from "../errors.js";
import { describeUnsuitableDocker } from "./docker-findings.js";
import type { DockerStatus } from "./docker-status.js";
import { inspectDocker, isVersionAtLeast } from "./docker-status.js";
import { commandFailure, createTestHost } from "./setup-host.test-support.js";

const CLIENT = "/usr/bin/docker";
const DAEMON = "/usr/bin/dockerd";
const DAEMON_DOWN = commandFailure("docker", "Cannot connect to the Docker daemon at unix:///var/run/docker.sock.", 1);

interface Answers {
  readonly client?: Error | string;
  readonly compose?: Error | string;
  readonly engine?: Error | string;
  readonly info?: Error | string;
}

function inspect(executables: readonly string[], answers: Answers = {}): Promise<DockerStatus> {
  const run: HostCommandRunner = async ({ args }) => {
    const [first] = args;
    const answer = first === "--version" ? answers.client ?? "Docker version 29.10.2, build 88096ef"
      : first === "version" ? answers.engine ?? "29.10.2"
      : first === "info" ? answers.info ?? "systemd|2|/var/lib/docker"
      : answers.compose ?? "5.8.1";
    if (answer instanceof Error) throw answer;
    return Buffer.from(`${answer}\n`);
  };
  return inspectDocker({ host: createTestHost({ executables }), run });
}

describe("inspectDocker", () => {
  it("accepts a current Docker and tells where its images are", async () => {
    await expect(inspect([CLIENT, DAEMON])).resolves.toEqual({
      composeVersion: "5.8.1", dataRoot: "/var/lib/docker", engineVersion: "29.10.2", kind: "ready",
    });
  });

  it("accepts Docker packaged by Debian and Ubuntu", async () => {
    await expect(inspect([CLIENT, DAEMON], { compose: "2.26.1-4", engine: "26.1.5+dfsg1" }))
      .resolves.toMatchObject({ kind: "ready" });
  });

  it("sees no Docker without its command, or with the client alone", async () => {
    await expect(inspect([])).resolves.toEqual({ kind: "absent" });
    await expect(inspect([CLIENT], { engine: DAEMON_DOWN })).resolves.toEqual({ kind: "absent" });
  });

  it("tells an installed Docker that does not run from an absent one", async () => {
    await expect(inspect([CLIENT, DAEMON], { engine: DAEMON_DOWN }))
      .resolves.toEqual({ cause: DAEMON_DOWN, kind: "stopped" });
  });

  it("finds snap Docker outside the command path and behind another client", async () => {
    const snap = { kind: "unsuitable", reason: "snap" };

    await expect(inspect(["/snap/bin/docker"])).resolves.toEqual(snap);
    await expect(inspect(["/snap/bin/docker", CLIENT], { engine: DAEMON_DOWN })).resolves.toEqual(snap);
    await expect(inspect([CLIENT], { info: "cgroupfs|2|/var/snap/docker/common/var-lib-docker" })).resolves.toEqual(snap);
  });

  it("is not fooled by podman answering as docker", async () => {
    await expect(inspect([CLIENT], { client: "podman version 4.9.3" }))
      .resolves.toEqual({ kind: "unsuitable", reason: "podman", version: "4.9.3" });
  });

  it.each<[string, Answers, Record<string, unknown>]>([
    ["an old engine", { engine: "20.10.24+dfsg1" }, { engineVersion: "20.10.24+dfsg1", reason: "engine-too-old" }],
    ["no Compose", { compose: commandFailure("docker", "unknown flag: --short", 125) }, { reason: "compose-missing" }],
    ["an old Compose", { compose: "v2.16.0" }, { composeVersion: "v2.16.0", reason: "compose-too-old" }],
    ["cgroup v1", { info: "cgroupfs|1|/var/lib/docker" }, { cgroupVersion: "1", reason: "cgroup" }],
    ["cgroup v1 under systemd", { info: "systemd|1|/var/lib/docker" }, { cgroupVersion: "1", reason: "cgroup" }],
    ["its own cgroup driver", { info: "cgroupfs|2|/var/lib/docker" }, { cgroupDriver: "cgroupfs", reason: "cgroup" }],
  ])("refuses %s", async (_, answers, expected) => {
    await expect(inspect([CLIENT, DAEMON], answers)).resolves.toMatchObject({ kind: "unsuitable", ...expected });
  });

  it("does not decide by an answer it cannot read", async () => {
    await expect(inspect([CLIENT, DAEMON], { info: "||" })).rejects.toMatchObject({ code: "OSINARA_DOCKER_INSPECTION_FAILED" });
    await expect(inspect([CLIENT, DAEMON], { client: commandFailure("docker", "", 127) }))
      .rejects.toMatchObject({ code: "OSINARA_DOCKER_INSPECTION_FAILED" });
  });

  it("does not take a cancelled installation for a stopped Docker", async () => {
    const cancelled = new InstallerError("OSINARA_INSTALL_CANCELLED", "Установка остановлена");

    await expect(inspect([CLIENT, DAEMON], { engine: cancelled })).rejects.toBe(cancelled);
  });
});

describe("isVersionAtLeast", () => {
  it("reads versions the way programs print them", () => {
    expect(isVersionAtLeast("v2.17.0", "2.17.0")).toBe(true);
    expect(isVersionAtLeast("2.40.3+ds1-0ubuntu1~24.04.1", "2.17.0")).toBe(true);
    expect(isVersionAtLeast("2.9.0", "2.17.0")).toBe(false);
    expect(isVersionAtLeast("24.0", "24.0.0")).toBe(true);
    expect(isVersionAtLeast("dev", "24.0.0")).toBe(false);
  });

  it("orders any two versions by their numbers", () => {
    const part = fc.integer({ max: 40, min: 0 });
    const version = fc.tuple(part, part, part);
    fc.assert(fc.property(version, version, (left, right) => {
      const weight = ([major, minor, patch]: readonly number[]): number => major! * 1e6 + minor! * 1e3 + patch!;
      expect(isVersionAtLeast(left.join("."), right.join("."))).toBe(weight(left) >= weight(right));
    }));
  });
});

describe("describeUnsuitableDocker", () => {
  it("stops the installation with a separate code for every reason", () => {
    const engineVersion = "24.0.7";
    const findings = [
      describeUnsuitableDocker({ kind: "unsuitable", reason: "snap" }),
      describeUnsuitableDocker({ kind: "unsuitable", reason: "podman", version: "4.9.3" }),
      describeUnsuitableDocker({ engineVersion, kind: "unsuitable", reason: "engine-too-old" }),
      describeUnsuitableDocker({ cause: DAEMON_DOWN, engineVersion, kind: "unsuitable", reason: "compose-missing" }),
      describeUnsuitableDocker({ composeVersion: "2.1.0", engineVersion, kind: "unsuitable", reason: "compose-too-old" }),
      describeUnsuitableDocker({ cgroupDriver: "cgroupfs", cgroupVersion: "1", engineVersion, kind: "unsuitable", reason: "cgroup" }),
      describeUnsuitableDocker({ cgroupDriver: "cgroupfs", cgroupVersion: "2", engineVersion, kind: "unsuitable", reason: "cgroup" }),
    ];

    expect(findings.every((finding) => finding.severity === "block")).toBe(true);
    expect(new Set(findings.map((finding) => finding.code)).size).toBe(findings.length);
  });
});
