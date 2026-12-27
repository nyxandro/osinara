/**
 * Reading apt's failures.
 *
 * Constructs covered:
 * - Output of real apt runs (3.2.1, folders and hosts replaced) and of its older versions, by kind.
 * - What the person sees: our code and words, without apt's English, unless the failure is unknown.
 * - Property: any output at all gets a code, an explanation and a next step.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { describeError } from "../errors.js";
import type { AptFailureKind } from "./apt-errors.js";
import { AptError, classifyAptFailure } from "./apt-errors.js";
import { commandFailure, commandTimeout } from "./setup-host.test-support.js";

const DOCKER = "https://download.docker.com/linux/ubuntu";
const OUTPUTS: readonly (readonly [AptFailureKind, string, string])[] = [
  ["locked", "OSINARA_APT_LOCKED", "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 913069 (apt-get)\nE: Unable to lock directory /var/lib/apt/lists/"],
  ["locked", "OSINARA_APT_LOCKED", "E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?"],
  ["interrupted", "OSINARA_APT_INTERRUPTED", "E: dpkg was interrupted, you must manually run 'dpkg --configure -a' to correct the problem."],
  ["interrupted", "OSINARA_APT_INTERRUPTED", "E: Unmet dependencies. Try 'apt --fix-broken install' with no packages (or specify a solution)."],
  ["interrupted", "OSINARA_APT_INTERRUPTED", "dpkg: dependency problems prevent configuration of docker-ce:\n docker-ce depends on containerd.io (>= 1.7.27); however:\n  Package containerd.io is not installed."],
  ["no-space", "OSINARA_APT_NO_SPACE", "E: You don't have enough free space in /var/cache/apt/archives/."],
  ["no-space", "OSINARA_APT_NO_SPACE", "dpkg: error processing archive /var/cache/apt/archives/docker-ce.deb (--unpack):\n cannot copy extracted data for './usr/bin/dockerd' to '/usr/bin/dockerd.dpkg-new': failed to write (No space left on device)\nE: Sub-process /usr/bin/dpkg returned an error code (1)"],
  ["clock", "OSINARA_HOST_CLOCK_WRONG", "E: Release file for http://archive.ubuntu.com/ubuntu/dists/noble-updates/InRelease is not valid yet (invalid for another 3h 5min 2s). Updates for this repository will not be applied."],
  ["sources", "OSINARA_APT_SOURCES_INVALID", `E: Conflicting values set for option Signed-By regarding source ${DOCKER}/ noble: /etc/apt/keyrings/docker.asc != /etc/apt/keyrings/docker.gpg\nE: The list of sources could not be read.`],
  ["unreachable", "OSINARA_APT_SOURCE_UNREACHABLE", `E: Failed to fetch ${DOCKER}/dists/noble/InRelease  Unable to connect to download.docker.com:443:\nE: Some index files failed to download. They have been ignored, or old ones used instead.`],
  ["unreachable", "OSINARA_APT_SOURCE_UNREACHABLE", `E: The repository '${DOCKER} noble Release' does not have a Release file.`],
  ["signature", "OSINARA_APT_SIGNATURE_INVALID", `W: OpenPGP signature verification failed: ${DOCKER} noble InRelease: The following signatures couldn't be verified because the public key is not available: NO_PUBKEY 7EA0A9C3F273FCD8\nE: The repository '${DOCKER} noble InRelease' is not signed.`],
  ["conflict", "OSINARA_APT_PACKAGE_CONFLICT", "E: Packages need to be removed but remove is disabled."],
  ["conflict", "OSINARA_APT_PACKAGE_CONFLICT", "E: Unable to correct problems, you have held broken packages."],
  ["conflict", "OSINARA_APT_PACKAGE_CONFLICT", "E: Unable to satisfy dependencies. Reached two conflicting assignments:\n   1. containerd.io:amd64=2.4.3-1 is selected for install"],
  ["not-found", "OSINARA_APT_PACKAGE_NOT_FOUND", "E: Unable to locate package jq"],
  ["not-found", "OSINARA_APT_PACKAGE_NOT_FOUND", "E: Package 'jq' has no installation candidate"],
];

describe("apt failures", () => {
  it.each(OUTPUTS)("recognises %s and answers %s", (kind, code, stderr) => {
    const failure = commandFailure("apt-get", stderr);
    expect(classifyAptFailure(failure).kind).toBe(kind);

    const described = describeError(new AptError(classifyAptFailure(failure), failure));
    expect(described.code).toBe(code);
    expect(described.hint).toBeDefined();
    // The runner's own "finished with code 100" would hide the explanation behind a general one.
    expect(described.explanations).toHaveLength(1);
    expect(described.explanations[0]).not.toContain("E: ");
  });

  it("keeps the original output as the cause for the log", () => {
    const failure = commandFailure("apt-get", "E: Unable to locate package jq");
    const { cause } = new AptError(classifyAptFailure(failure), failure);

    expect((cause as Error).message).toContain("Unable to locate package jq");
    expect((cause as Error).message).toContain("код 100");
  });

  it("extracts the names a person needs", () => {
    const outputs = (kind: AptFailureKind) =>
      OUTPUTS.filter((output) => output[0] === kind).map(([, , stderr]) => classifyAptFailure(commandFailure("apt-get", stderr)));

    expect(outputs("locked")[0]?.lockHolder).toBe("apt-get");
    expect(outputs("unreachable").map((failure) => failure.host)).toEqual(["download.docker.com", "download.docker.com"]);
    expect(outputs("not-found").map((failure) => failure.packageName)).toEqual(["jq", "jq"]);
  });

  it("does not take missing rights for a busy queue", () => {
    const stderr = "E: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)\nE: Unable to lock directory /var/lib/apt/lists/";
    expect(classifyAptFailure(commandFailure("apt-get", stderr)).kind).toBe("unknown");
  });

  it("tells a stopped command from a failed one", () => {
    const failure = commandTimeout("apt-get");
    const described = describeError(new AptError(classifyAptFailure(failure), failure));

    expect(classifyAptFailure(failure)).toMatchObject({ kind: "timed-out", line: "" });
    expect(described.code).toBe("OSINARA_APT_TIMED_OUT");
  });

  it("quotes the system only when the failure is unknown", () => {
    const failure = commandFailure("apt-get", "W: something minor\nE: Something nobody has seen before");
    const described = describeError(new AptError(classifyAptFailure(failure), failure));

    expect(described.code).toBe("OSINARA_APT_FAILED");
    expect(described.explanations.join()).toContain("E: Something nobody has seen before");
    expect(described.explanations.join()).not.toContain("something minor");
  });

  it("explains any output whatsoever", () => {
    const fragment = fc.oneof(fc.string(), fc.constantFrom(...OUTPUTS.map(([, , stderr]) => stderr)));
    fc.assert(fc.property(fc.array(fragment, { maxLength: 4 }), (lines) => {
      const failure = commandFailure("apt-get", lines.join("\n"));
      const described = describeError(new AptError(classifyAptFailure(failure), failure));
      expect(described.code).toMatch(/^OSINARA_(?:APT|HOST)_[A-Z_]+$/u);
      expect(described.explanations).toHaveLength(1);
      expect(described.hint).toBeTruthy();
    }));
  });
});
