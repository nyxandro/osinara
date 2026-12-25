/**
 * Reasons of a failed Docker command.
 *
 * Constructs covered:
 * - The usual refusals of a fresh server get their own code and a way out.
 * - An unknown refusal and a timeout share one code, and the technical text survives as the cause.
 * - A stopped program and an already explained error are not touched.
 */
import { describe, expect, it } from "vitest";

import { commandFailure, commandTimeout } from "../docker-setup/setup-host.test-support.js";
import { describeError, InstallerError } from "../errors.js";
import { cancelled } from "./context.js";
import { explainDockerFailure, UNKNOWN_FAILURE_CODE } from "./docker-failure.js";

const LOG_PATH = "/var/log/osinara-install.log";
const explain = (error: unknown): unknown => explainDockerFailure(error, "запустить Osinara", LOG_PATH);

describe("a failed Docker command", () => {
  it.each([
    ["OSINARA_INSTALL_DISK_FULL", "write /var/lib/docker/tmp/x: no space left on device"],
    ["OSINARA_INSTALL_PORT_UNAVAILABLE", "Bind for 0.0.0.0:443 failed: port is already allocated"],
    ["OSINARA_INSTALL_PORT_UNAVAILABLE", "listen tcp4 127.0.0.1:8082: bind: address already in use"],
    ["OSINARA_INSTALL_DOCKER_UNREACHABLE", "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"],
    ["OSINARA_INSTALL_DOCKER_NETWORK_FAILED", "Failed to Setup IP tables: iptables failed: No chain/target/match by that name"],
    ["OSINARA_INSTALL_DOCKER_NETWORK_FAILED", "could not find an available, non-overlapping IPv4 address pool among the defaults"],
  ])("is recognised as %s", (code, stderr) => {
    const described = describeError(explain(commandFailure("docker", stderr, 1)));

    expect(described.code).toBe(code);
    expect(described.hint).toBeDefined();
  });

  it("keeps Docker's own words as the cause and out of the explanation", () => {
    const error = explain(commandFailure("docker", "something nobody has seen", 1)) as InstallerError;

    expect(describeError(error).code).toBe(UNKNOWN_FAILURE_CODE);
    expect(describeError(error).explanations.join()).not.toContain("something nobody has seen");
    expect(error.cause).toEqual(expect.objectContaining({ message: expect.stringContaining("something nobody has seen") }));
    expect(error.hint).toContain(LOG_PATH);
  });

  it("tells a timeout apart from a refusal", () => {
    const [timeout, refusal] = [commandTimeout("docker"), commandFailure("docker", "", 1)]
      .map((error) => describeError(explain(error)));

    expect(timeout!.code).toBe(UNKNOWN_FAILURE_CODE);
    expect(timeout!.explanations).not.toEqual(refusal!.explanations);
  });

  it.each([cancelled(), new InstallerError("ALREADY_EXPLAINED", "понятно"), new Error("a bug")])(
    "passes %s through unchanged", (error) => {
      expect(explain(error)).toBe(error);
    },
  );
});
