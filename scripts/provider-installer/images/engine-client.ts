/**
 * Minimal Docker Engine API client over the local unix socket.
 *
 * Exports:
 * - `DOCKER_SOCKET_PATH`: where the Engine listens on every supported server.
 * - `PullEvent`: one progress message of a running download, in both image stores of the Engine.
 * - `DockerEngineClient`: "is this image here" and "download this image".
 * - `createDockerEngineClient`: the implementation on `node:http`.
 *
 * The docker command reports progress only as terminal drawing, so the installer asks the Engine
 * itself. Every failure is a `DockerEngineError`; an aborted call rejects with the abort reason.
 */
import { request as httpRequest, type IncomingMessage } from "node:http";

import { DockerEngineError, engineErrorFromMessage } from "./engine-errors.js";
import { parseImageReference } from "./image-reference.js";
import { readJsonLines } from "./json-lines.js";

export const DOCKER_SOCKET_PATH = "/var/run/docker.sock";

/** The newest API version whose documentation this client was written against. */
const NEWEST_API_VERSION = "1.54";
/** Local questions answer at once; the reserve is for a server whose disk is busy. */
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 64 * 1024;

export interface PullEvent {
  /** Short layer id, or the tag or an empty string for messages about the whole image. */
  readonly id: string;
  readonly status: string;
  readonly progress: {
    readonly current: number;
    /** Absent while the Engine does not know the size. */
    readonly total: number | null;
    /** `seconds`: the Engine only counts the time that passed, which proves no work. */
    readonly unit: "bytes" | "seconds";
  } | null;
}

export interface DockerEngineClient {
  readonly imageExists: (reference: string, options?: { readonly signal?: AbortSignal }) => Promise<boolean>;
  /** Resolves when the image is complete. An abort also makes the Engine stop the download. */
  readonly pull: (reference: string, options: {
    readonly onEvent: (event: PullEvent) => void;
    readonly signal?: AbortSignal;
  }) => Promise<void>;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null ? value as Readonly<Record<string, unknown>> : {};
}

function size(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Returns null for messages that carry no status, such as push metadata. */
function toPullEvent(message: Readonly<Record<string, unknown>>): PullEvent | null {
  if (typeof message.status !== "string" || message.status === "") return null;
  const detail = record(message.progressDetail);
  const current = size(detail.current);
  const total = size(detail.total);
  return {
    id: typeof message.id === "string" ? message.id : "",
    progress: current === null && total === null
      ? null
      : { current: current ?? 0, total, unit: detail.units === "s" ? "seconds" : "bytes" },
    status: message.status,
  };
}

function errorTextOf(message: Readonly<Record<string, unknown>>): string | null {
  const detail = record(message.errorDetail).message;
  if (typeof detail === "string" && detail !== "") return detail;
  return typeof message.error === "string" && message.error !== "" ? message.error : null;
}

async function readBody(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    length += chunk.byteLength;
    if (length <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function failedResponse(response: IncomingMessage): Promise<DockerEngineError> {
  const status = response.statusCode ?? 0;
  const body = await readBody(response);
  let message = body;
  try {
    const parsed = record(JSON.parse(body)).message;
    if (typeof parsed === "string") message = parsed;
  } catch {
    // Not the documented {"message": ...}: the raw body is then the only description there is.
  }
  return engineErrorFromMessage(`HTTP ${status}: ${message}`, status);
}

/** API versions are "major.minor" and compare as numbers: 1.9 is older than 1.41. */
function olderVersion(left: string, right: string): string {
  const [leftMajor = 0, leftMinor = 0] = left.split(".").map(Number);
  const [rightMajor = 0, rightMinor = 0] = right.split(".").map(Number);
  return leftMajor < rightMajor || (leftMajor === rightMajor && leftMinor < rightMinor) ? left : right;
}

export function createDockerEngineClient(input: {
  readonly requestTimeoutMs?: number;
  readonly socketPath: string;
}): DockerEngineClient {
  const requestTimeoutMs = input.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  let apiVersion: string | undefined;

  async function send(method: "GET" | "POST", path: string, signal: AbortSignal | undefined): Promise<IncomingMessage> {
    return await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest({
        // One connection per call: a kept one may be closed by the Engine just as we reuse it.
        agent: false,
        headers: { Host: "docker" },
        method,
        path,
        signal,
        socketPath: input.socketPath,
      });
      request.once("response", resolve);
      // Stays attached: an abort after the response reports here once more and must not go unhandled.
      request.on("error", reject);
      request.end();
    });
  }

  /** Turns transport failures into one kind; what the Engine reported itself passes through. */
  async function guarded<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof DockerEngineError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new DockerEngineError("engine-unavailable", `Docker Engine connection failed: ${detail}`, { cause: error });
    }
  }

  async function ask(path: string, signal: AbortSignal | undefined): Promise<{
    readonly body: string;
    readonly response: IncomingMessage;
  }> {
    const limit = AbortSignal.timeout(requestTimeoutMs);
    const response = await send("GET", path, signal ? AbortSignal.any([signal, limit]) : limit);
    if (response.statusCode !== 200) throw await failedResponse(response);
    return { body: await readBody(response), response };
  }

  /** Requests without a version are deprecated, and an old Engine rejects a version it does not know. */
  async function versionPrefix(signal: AbortSignal | undefined): Promise<string> {
    if (apiVersion === undefined) {
      const { response } = await ask("/_ping", signal);
      const reported = response.headers["api-version"];
      if (typeof reported !== "string" || !/^\d+\.\d+$/u.test(reported)) {
        throw new DockerEngineError("engine-failure", `Docker Engine reported no API version: ${String(reported)}`);
      }
      apiVersion = olderVersion(reported, NEWEST_API_VERSION);
    }
    return `/v${apiVersion}`;
  }

  return {
    imageExists: async (reference, options = {}) => {
      const { lookup } = parseImageReference(reference);
      return await guarded(options.signal, async () => {
        const prefix = await versionPrefix(options.signal);
        try {
          await ask(`${prefix}/images/${lookup}/json`, options.signal);
          return true;
        } catch (error) {
          if (error instanceof DockerEngineError && error.httpStatus === 404) return false;
          throw error;
        }
      });
    },
    pull: async (reference, options) => {
      const { name, selector } = parseImageReference(reference);
      await guarded(options.signal, async () => {
        const prefix = await versionPrefix(options.signal);
        const query = new URLSearchParams({ fromImage: name, tag: selector });
        const response = await send("POST", `${prefix}/images/create?${query.toString()}`, options.signal);
        if (response.statusCode !== 200) throw await failedResponse(response);
        for await (const value of readJsonLines(response as AsyncIterable<Uint8Array>)) {
          const message = record(value);
          // The status line is long gone by the time a layer fails, so failures arrive inside HTTP 200.
          const failure = errorTextOf(message);
          if (failure !== null) throw engineErrorFromMessage(failure);
          const event = toPullEvent(message);
          if (event) options.onEvent(event);
        }
      });
    },
  };
}
