/**
 * Docker Engine client tests against a local unix socket that speaks the Engine's protocol.
 *
 * Constructs covered:
 * - `createDockerEngineClient`: requests as the Engine expects them, streamed events, every way to fail.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createDockerEngineClient, type DockerEngineClient, type PullEvent } from "./engine-client.js";

const DIGEST = `sha256:${"0f".repeat(32)}`;
const IMAGE = `pgvector/pgvector:pg17@${DIGEST}`;
const cleanups: (() => Promise<void>)[] = [];

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function engine(handler: Handler, options: {
  readonly apiVersion?: string;
  readonly requestTimeoutMs?: number;
} = {}): Promise<{ readonly client: DockerEngineClient; readonly requests: string[]; readonly server: Server }> {
  const directory = mkdtempSync(join(tmpdir(), "osinara-engine-"));
  const socketPath = join(directory, "docker.sock");
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.url === "/_ping") {
      response.setHeader("Api-Version", options.apiVersion ?? "1.57");
      response.end("OK");
      return;
    }
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { force: true, recursive: true });
  });
  return {
    client: createDockerEngineClient({ requestTimeoutMs: options.requestTimeoutMs, socketPath }),
    requests,
    server,
  };
}

function line(message: unknown): string {
  return `${JSON.stringify(message)}\r\n`;
}

async function pullEvents(client: DockerEngineClient): Promise<PullEvent[]> {
  const events: PullEvent[] = [];
  await client.pull(IMAGE, { onEvent: (event) => events.push(event) });
  return events;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("createDockerEngineClient", () => {
  it("asks for the exact digest and reports the events of both image stores", async () => {
    const { client, requests } = await engine((_request, response) => {
      response.write(line({ id: "pg17", status: "Pulling from pgvector/pgvector" }));
      response.write(line({ id: "aaa", progressDetail: { current: 5, total: 10 }, progress: "[=>]", status: "Downloading" }));
      response.write(line({ id: "bbb", progressDetail: {}, status: "Download complete" }));
      response.write(line({ id: "bbb", progressDetail: { current: 3, units: "s" }, status: "Extracting" }));
      response.write(line({ aux: { Tag: "x" } }));
      response.end(line({ status: `Digest: ${DIGEST}` }));
    });

    await expect(pullEvents(client)).resolves.toEqual([
      { id: "pg17", progress: null, status: "Pulling from pgvector/pgvector" },
      { id: "aaa", progress: { current: 5, total: 10, unit: "bytes" }, status: "Downloading" },
      { id: "bbb", progress: null, status: "Download complete" },
      { id: "bbb", progress: { current: 3, total: null, unit: "seconds" }, status: "Extracting" },
      { id: "", progress: null, status: `Digest: ${DIGEST}` },
    ]);
    const url = new URL(requests[1]!.replace("POST ", "http://docker"));
    expect(url.pathname).toMatch(/^\/v1\.\d+\/images\/create$/u);
    expect(Object.fromEntries(url.searchParams)).toEqual({ fromImage: "pgvector/pgvector", tag: DIGEST });
  });

  it("speaks the version of an older Engine and asks for it once", async () => {
    const { client, requests } = await engine((_request, response) => response.end("{}"), { apiVersion: "1.43" });

    await client.imageExists(IMAGE);
    await client.imageExists("traefik:v3");

    expect(requests).toEqual([
      "GET /_ping",
      `GET /v1.43/images/pgvector/pgvector@${DIGEST}/json`,
      "GET /v1.43/images/traefik:v3/json",
    ]);
  });

  it("tells a missing image from an Engine that failed", async () => {
    let status = 404;
    const { client } = await engine((_request, response) => {
      response.statusCode = status;
      response.end(JSON.stringify({ message: "No such image" }));
    });

    await expect(client.imageExists(IMAGE)).resolves.toBe(false);
    status = 500;
    await expect(client.imageExists(IMAGE)).rejects.toMatchObject({ httpStatus: 500 });
  });

  it("reports a refusal that arrives instead of the stream", async () => {
    const { client } = await engine((_request, response) => {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: "manifest unknown" }));
    });

    await expect(pullEvents(client)).rejects.toMatchObject({ httpStatus: 404, kind: "not-found" });
  });

  it("reports a failure inside a successful stream", async () => {
    const { client } = await engine((_request, response) => {
      response.write(line({ id: "aaa", status: "Pulling fs layer" }));
      const message = "failed to register layer: write /a: no space left on device";
      response.end(line({ error: message, errorDetail: { message } }));
    });

    await expect(pullEvents(client)).rejects.toMatchObject({ kind: "no-space" });
  });

  it("does not take a broken stream for a finished download", async () => {
    const { client } = await engine((_request, response) => {
      response.write(line({ id: "aaa", status: "Pulling fs layer" }), () => response.socket?.destroy());
    });

    await expect(pullEvents(client)).rejects.toMatchObject({ kind: "engine-unavailable", transient: true });
  });

  it("closes the connection on abort, which makes the Engine stop, and rejects with the reason", async () => {
    let closed: () => void;
    const connectionClosed = new Promise<void>((resolve) => { closed = resolve; });
    const { client } = await engine((_request, response) => {
      response.on("close", () => closed());
      response.write(line({ id: "aaa", status: "Pulling fs layer" }));
    });
    const controller = new AbortController();
    const reason = new Error("cancelled by the person");

    await expect(client.pull(IMAGE, {
      onEvent: () => controller.abort(reason),
      signal: controller.signal,
    })).rejects.toBe(reason);
    await connectionClosed;
  });

  it("names a missing and a silent Engine the same way", async () => {
    const absent = createDockerEngineClient({ socketPath: join(tmpdir(), "osinara-no-such.sock") });
    const { client: silent } = await engine(() => undefined, { requestTimeoutMs: 50 });

    await expect(absent.imageExists(IMAGE)).rejects.toMatchObject({ kind: "engine-unavailable" });
    await expect(silent.imageExists(IMAGE)).rejects.toMatchObject({ kind: "engine-unavailable" });
  });
});
