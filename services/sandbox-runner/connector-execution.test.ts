/**
 * One-shot connector command tests, with the test-only connector's profile.
 *
 * Constructs covered:
 * - The container takes the program, token variable, label and limits from the profile; the runner adds
 *   one workspace, the egress proxy and a read-only root.
 * - The exact argv runs once under `timeout` in a container named for the profile, removed afterwards,
 *   also when the run is cancelled.
 * - A command the profile rejects and an unknown profile never reach Docker.
 */
import { PassThrough } from "node:stream";

import type Docker from "dockerode";
import { describe, expect, it, vi } from "vitest";

import { runnerProfile as fixtureProfile } from "../../agent/connectors/test-support/fixture/runner-profile.js";
import type { ConnectorExecutionRequest } from "../../agent/lib/sandbox-runner/sandbox-runner-contract.js";
import { executeConnectorContainer } from "./connector-execution.js";
import { buildConnectorContainerOptions } from "./docker-sandbox-options.js";

vi.mock("./connector-profiles.js", async () => {
  const { runnerProfile } = await import("../../agent/connectors/test-support/fixture/runner-profile.js");
  return {
    connectorRunnerProfile(name: string) {
      if (name !== "fixture") throw new Error(`AGENT_SANDBOX_RUNNER_CONNECTOR_PROFILE_UNKNOWN: the runner has no profile "${name}"`);
      return runnerProfile;
    },
  };
});

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";

const runtime = {
  egressNetwork: "osinara_sandbox-egress",
  image: "osinara-sandbox-runtime:local",
  project: "osinara",
  toolsVolume: "osinara_tool-environments",
  workspaceVolume: "osinara_workspace-data",
};

function request(overrides: Partial<ConnectorExecutionRequest> = {}): ConnectorExecutionRequest {
  return {
    accessToken: "access-secret",
    argv: ["items", "list", "--params", "{}"],
    profile: "fixture",
    timeoutMs: 60_000,
    workspaceId: WORKSPACE_ID,
    ...overrides,
  };
}

function dockerHarness(output: { exitCode: number; stderr: string; stdout: string }) {
  const remove = vi.fn(async () => undefined);
  const stream = Object.assign(new PassThrough(), { destroy: vi.fn() });
  const container = {
    attach: vi.fn(async () => stream),
    remove,
    start: vi.fn(async () => undefined),
    wait: vi.fn(async () => ({ StatusCode: output.exitCode })),
  };
  const docker = {
    createContainer: vi.fn(async () => container),
    modem: {
      demuxStream: vi.fn((_stream, stdout: PassThrough, stderr: PassThrough) => {
        stdout.end(output.stdout);
        stderr.end(output.stderr);
      }),
    },
  };
  return { container, docker, remove };
}

describe("buildConnectorContainerOptions", () => {
  it("takes the program, token, label and limits from the profile and adds only the runner's boundary", () => {
    const dangerous = "$(touch /tmp/pwned); a && rm -rf /";
    const options = buildConnectorContainerOptions(runtime, fixtureProfile, request({
      argv: ["items", "create", "--title", dangerous],
    }));

    expect(options.Cmd).toEqual(["/opt/osinara/fixture", "items", "create", "--title", dangerous]);
    expect(options.Env).toEqual([
      "FIXTURE_TOKEN=access-secret",
      "HOME=/tmp",
      "HTTP_PROXY=http://sandbox-egress-proxy:3128",
      "HTTPS_PROXY=http://sandbox-egress-proxy:3128",
      "LANG=C.UTF-8",
      "NO_PROXY=localhost,127.0.0.1,sandbox-egress-proxy",
      "http_proxy=http://sandbox-egress-proxy:3128",
      "https_proxy=http://sandbox-egress-proxy:3128",
    ]);
    expect(options.HostConfig).toMatchObject({
      CapDrop: ["ALL"],
      Memory: 512 * 1024 * 1024,
      Mounts: [{
        Source: "osinara_workspace-data",
        Target: "/workspace",
        Type: "volume",
        VolumeOptions: { Subpath: WORKSPACE_ID },
      }],
      NanoCpus: 500_000_000,
      NetworkMode: "osinara_sandbox-egress",
      PidsLimit: 64,
      Privileged: false,
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
    });
    expect(options.Labels).toEqual({
      "dev.osinara.fixture-execution": "true",
      "dev.osinara.sandbox.project": "osinara",
    });
  });
});

describe("executeConnectorContainer", () => {
  it("runs the exact argv once under a time limit and removes the container", async () => {
    const harness = dockerHarness({ exitCode: 0, stderr: "warning\n", stdout: "{\"items\":[]}" });

    const result = await executeConnectorContainer({
      docker: harness.docker as unknown as Docker,
      request: request(),
      runtime,
    });

    expect(result).toMatchObject({ exitCode: 0, stderr: "warning\n", stdout: "{\"items\":[]}" });
    expect(harness.docker.createContainer).toHaveBeenCalledTimes(1);
    expect(harness.docker.createContainer).toHaveBeenCalledWith(expect.objectContaining({
      Cmd: [
        "timeout", "--signal=TERM", "--kill-after=5s", "60",
        "/opt/osinara/fixture", "items", "list", "--params", "{}",
      ],
      name: expect.stringMatching(/^osinara-connector-fixture-[0-9a-f-]{36}$/u),
    }));
    expect(harness.container.start).toHaveBeenCalledTimes(1);
    expect(harness.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  it("removes the container when the run is cancelled", async () => {
    const harness = dockerHarness({ exitCode: 0, stderr: "", stdout: "" });
    harness.container.wait.mockImplementation(() => new Promise(() => undefined));
    harness.docker.modem.demuxStream.mockImplementation(() => undefined);
    const controller = new AbortController();

    const running = executeConnectorContainer({
      docker: harness.docker as unknown as Docker,
      request: request(),
      runtime,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(harness.container.start).toHaveBeenCalled());
    controller.abort(new Error("turn stopped"));

    await expect(running).rejects.toThrow("turn stopped");
    expect(harness.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  it("does not start a command the profile rejects", async () => {
    const harness = dockerHarness({ exitCode: 0, stderr: "", stdout: "" });

    await expect(executeConnectorContainer({
      docker: harness.docker as unknown as Docker,
      request: request({ argv: ["forbidden", "items"] }),
      runtime,
    })).rejects.toThrow("FIXTURE_COMMAND_FORBIDDEN");
    expect(harness.docker.createContainer).not.toHaveBeenCalled();
  });

  it("names a profile the runner does not have and starts nothing", async () => {
    const harness = dockerHarness({ exitCode: 0, stderr: "", stdout: "" });

    await expect(executeConnectorContainer({
      docker: harness.docker as unknown as Docker,
      request: request({ profile: "missing" }),
      runtime,
    })).rejects.toThrow("AGENT_SANDBOX_RUNNER_CONNECTOR_PROFILE_UNKNOWN");
    expect(harness.docker.createContainer).not.toHaveBeenCalled();
  });
});
