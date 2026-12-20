/**
 * One-shot credentialed execution of a connector's program (#596).
 *
 * Export:
 * - `executeConnectorContainer`: checks the exact argv with the connector's profile, then runs it once in
 *   a container of its own with one workspace, the egress proxy and the token, bounded output, and removal. The
 *   copies of the files the command attaches go into that container before it starts (`connector-attachments.ts`).
 */
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

import type Docker from "dockerode";

import {
  SANDBOX_RUNNER_MAX_OUTPUT_BYTES,
  type ConnectorExecutionRequest,
  type SandboxRunnerProcessResponse,
} from "../../agent/lib/sandbox-runner/sandbox-runner-contract.js";
import { requireStagedAttachments, writeStagedAttachments } from "./connector-attachments.js";
import { connectorRunnerProfile } from "./connector-profiles.js";
import { collectLimitedStream, type DestroyableStream } from "./docker-sandbox-files.js";
import {
  buildConnectorContainerOptions,
  type SandboxDockerRuntime,
} from "./docker-sandbox-options.js";

const PROCESS_KILL_GRACE_SECONDS = 5;

export async function executeConnectorContainer(input: {
  docker: Docker;
  request: ConnectorExecutionRequest;
  runtime: SandboxDockerRuntime;
  signal?: AbortSignal;
}): Promise<SandboxRunnerProcessResponse> {
  const profile = connectorRunnerProfile(input.request.profile);
  // The privileged runner repeats the connector's own check before it accepts the live token.
  profile.validate(input.request.argv);
  requireStagedAttachments(profile, input.request);
  const options = buildConnectorContainerOptions(input.runtime, profile, input.request);
  options.Cmd = [
    "timeout",
    "--signal=TERM",
    `--kill-after=${PROCESS_KILL_GRACE_SECONDS}s`,
    String(Math.max(1, Math.ceil(input.request.timeoutMs / 1_000))),
    ...(options.Cmd ?? []),
  ];
  options.name = `osinara-connector-${input.request.profile}-${randomUUID()}`;
  const container = await input.docker.createContainer(options);
  let stream: (NodeJS.ReadWriteStream & DestroyableStream) | null = null;
  try {
    await writeStagedAttachments(container, input.request);
    // docker-modem hands over the attached HTTP stream, a Node stream with `destroy` the types leave out.
    stream = await container.attach({ stream: true, stderr: true, stdout: true }) as NodeJS.ReadWriteStream & DestroyableStream;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on("error", () => undefined);
    stderr.on("error", () => undefined);
    input.docker.modem.demuxStream(stream, stdout, stderr);
    stream.once("end", () => {
      stdout.end();
      stderr.end();
    });
    stream.once("error", (error) => {
      stdout.destroy(error);
      stderr.destroy(error);
    });

    await container.start();
    const aborted = new Promise<never>((_resolve, reject) => {
      if (input.signal?.aborted) return reject(input.signal.reason);
      input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
    });
    const wait = container.wait();
    const [status, stdoutBytes, stderrBytes] = await Promise.race([
      Promise.all([
        wait,
        collectLimitedStream(stdout, SANDBOX_RUNNER_MAX_OUTPUT_BYTES),
        collectLimitedStream(stderr, SANDBOX_RUNNER_MAX_OUTPUT_BYTES),
      ]),
      aborted,
    ]);
    return {
      exitCode: status.StatusCode,
      processId: randomUUID(),
      stderr: stderrBytes.toString("utf8"),
      stdout: stdoutBytes.toString("utf8"),
    };
  } finally {
    stream?.destroy();
    // Credential-bearing compute is never durable, including cancellation and output-limit paths.
    await container.remove({ force: true, v: true });
  }
}
