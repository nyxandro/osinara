/**
 * One-shot connector command tests, with the test-only connector's profile.
 *
 * Constructs covered:
 * - The container takes the program, token variable, label and limits from the profile; the runner adds
 *   one workspace, the egress proxy and a read-only root.
 * - The exact argv runs once under `timeout` in a container named for the profile, removed afterwards,
 *   also when the run is cancelled.
 * - A command the profile rejects and an unknown profile never reach Docker.
 * - Attachments (#618): the copies the application sent go into a folder of their own, written before the program
 *   starts and made its working directory; a file argument that is not one of them stops the run before Docker.
 */
import { PassThrough, Readable } from "node:stream";

import type Docker from "dockerode";
import tar from "tar-stream";
import { describe, expect, it, vi } from "vitest";

import { runnerProfile as fixtureProfile } from "../../agent/connectors/test-support/fixture/runner-profile.js";
import { type ConnectorExecutionRequest, parseConnectorExecutionRequest } from "../../agent/lib/sandbox-runner/sandbox-runner-contract.js";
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
  const order: string[] = [];
  const container = {
    attach: vi.fn(async () => stream),
    putArchive: vi.fn(async (_archive: NodeJS.ReadableStream, _options: { path: string }) => { order.push("putArchive"); }),
    remove,
    start: vi.fn(async () => { order.push("start"); }),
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
  return { container, docker, order, remove };
}

/** The entries of a tar archive the runner wrote, by name. */
async function archiveEntries(archive: NodeJS.ReadableStream): Promise<Record<string, { content: string; mode: number | undefined; type: string }>> {
  const entries: Record<string, { content: string; mode: number | undefined; type: string }> = {};
  const extract = tar.extract();
  const done = new Promise<void>((resolve, reject) => {
    extract.on("entry", (header, entry, next) => {
      const chunks: Buffer[] = [];
      entry.on("data", (chunk: Buffer) => chunks.push(chunk));
      entry.on("end", () => {
        entries[header.name] = { content: Buffer.concat(chunks).toString("utf8"), mode: header.mode, type: header.type ?? "file" };
        next();
      });
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
  });
  (archive as Readable).pipe(extract);
  await done;
  return entries;
}

const ATTACHMENTS = [
  { contentBase64: Buffer.from("акт").toString("base64"), name: "акт.docx" },
  { contentBase64: Buffer.from("фото").toString("base64"), name: "фото 1.jpg" },
];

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

  it("puts the attached copies into a folder of their own before the program starts", async () => {
    const harness = dockerHarness({ exitCode: 0, stderr: "", stdout: "{}" });

    await executeConnectorContainer({
      docker: harness.docker as unknown as Docker,
      request: request({
        argv: ["mail", "send", "--attach", "/attachments/1/акт.docx", "--attach", "/attachments/2/фото 1.jpg"],
        attachments: ATTACHMENTS,
      }),
      runtime,
    });

    expect(harness.docker.createContainer).toHaveBeenCalledWith(expect.objectContaining({
      HostConfig: expect.objectContaining({
        Mounts: expect.arrayContaining([{ Source: "", Target: "/attachments", Type: "volume" }]),
        ReadonlyRootfs: true,
      }),
      WorkingDir: "/attachments",
    }));
    expect(harness.order).toEqual(["putArchive", "start"]);
    const [archive, options] = harness.container.putArchive.mock.calls[0]!;
    expect(options).toEqual({ path: "/attachments" });
    const entries = await archiveEntries(archive);
    expect(entries["1/акт.docx"]).toMatchObject({ content: "акт", mode: 0o444, type: "file" });
    expect(entries["2/фото 1.jpg"]).toMatchObject({ content: "фото", type: "file" });
    expect(harness.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  it.each([
    ["a file of the chat's folder", ["mail", "send", "--attach", "/workspace/personal/акт.docx"]],
    ["a copy it was not sent", ["mail", "send", "--attach", "/attachments/3/x.pdf"]],
    ["a system file", ["mail", "send", "--attach", "/proc/self/environ"]],
  ])("refuses %s as an attachment before Docker", async (_name, argv) => {
    const harness = dockerHarness({ exitCode: 0, stderr: "", stdout: "" });

    await expect(executeConnectorContainer({
      docker: harness.docker as unknown as Docker,
      request: request({ argv, attachments: ATTACHMENTS }),
      runtime,
    })).rejects.toThrow("AGENT_SANDBOX_RUNNER_ATTACHMENT_INVALID");
    expect(harness.docker.createContainer).not.toHaveBeenCalled();
  });

  it("refuses an attached file the request carries no copy for, and copies sent to a program that reads none", async () => {
    const harness = dockerHarness({ exitCode: 0, stderr: "", stdout: "" });

    await expect(executeConnectorContainer({
      docker: harness.docker as unknown as Docker,
      request: request({ argv: ["mail", "send", "--attach", "/attachments/1/акт.docx"] }),
      runtime,
    })).rejects.toThrow("AGENT_SANDBOX_RUNNER_ATTACHMENT_INVALID");
    await expect(executeConnectorContainer({
      docker: harness.docker as unknown as Docker,
      request: request({ argv: ["mail", "send"], attachments: ATTACHMENTS }),
      runtime,
    })).rejects.toThrow("AGENT_SANDBOX_RUNNER_ATTACHMENT_INVALID");
    expect(harness.docker.createContainer).not.toHaveBeenCalled();
  });
});

describe("parseConnectorExecutionRequest attachments", () => {
  it.each([["../x"], ["a/b"], ["."], [".."], [""], ["a\\b"]])("refuses the attachment name %j", (name) => {
    expect(() => parseConnectorExecutionRequest({ ...request(), attachments: [{ contentBase64: "YQ==", name }] }))
      .toThrow("AGENT_SANDBOX_RUNNER_CONNECTOR_REQUEST_INVALID");
  });

  it("refuses more than ten copies and more than 25 MB together", () => {
    const eleven = Array.from({ length: 11 }, (_, index) => ({ contentBase64: "YQ==", name: `${index}.txt` }));
    expect(() => parseConnectorExecutionRequest({ ...request(), attachments: eleven }))
      .toThrow("AGENT_SANDBOX_RUNNER_CONNECTOR_REQUEST_INVALID");
    const half = Buffer.alloc(13 * 1024 * 1024).toString("base64");
    expect(() => parseConnectorExecutionRequest({
      ...request(), attachments: [{ contentBase64: half, name: "a.bin" }, { contentBase64: half, name: "b.bin" }],
    })).toThrow("AGENT_SANDBOX_RUNNER_CONNECTOR_REQUEST_INVALID");
  });
});
