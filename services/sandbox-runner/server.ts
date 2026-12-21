/**
 * Private HTTP boundary for sandbox lifecycle and execution.
 *
 * Exports:
 * - `createSandboxRunnerServer`: creates a dependency-injected internal HTTP server.
 *
 * Routes:
 * - Health, sessions, binary files, and isolated credentialed connector commands.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import {
  parseConnectorExecutionRequest,
  parseCreateSandboxRequest,
  parseSandboxProcessRequest,
  parseSandboxRemovePathRequest,
  parseSandboxSessionId,
  parseSandboxWorkspaceId,
  SANDBOX_PROCESS_LIMIT_CODE,
  SANDBOX_PROCESS_LIMIT_MESSAGE,
  SANDBOX_RUNNER_API_PREFIX,
  SANDBOX_RUNNER_REQUEST_MAX_BYTES,
} from "../../agent/lib/sandbox-runner/sandbox-runner-contract.js";
import type { SandboxEngine } from "./sandbox-engine.js";
import { parseSkillSyncRequest } from "../../agent/lib/sandbox-runner/skill-sync-contract.js";

interface ServerDependencies {
  engine: SandboxEngine;
}

const PROCESS_ROUTE = new RegExp(
  `^${SANDBOX_RUNNER_API_PREFIX}/sessions/([^/]+)/processes$`,
  "u",
);
const FILE_ROUTE = new RegExp(`^${SANDBOX_RUNNER_API_PREFIX}/sessions/([^/]+)/files$`, "u");
const STOP_ROUTE = new RegExp(`^${SANDBOX_RUNNER_API_PREFIX}/sessions/([^/]+)/stop$`, "u");
const TOOL_ENVIRONMENT_ROUTE = new RegExp(
  `^${SANDBOX_RUNNER_API_PREFIX}/tool-environments/([^/]+)$`,
  "u",
);

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function sendEmpty(response: ServerResponse, status: number): void {
  response.writeHead(status);
  response.end();
}

async function readBody(request: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > SANDBOX_RUNNER_REQUEST_MAX_BYTES) {
      throw new Error("AGENT_SANDBOX_RUNNER_REQUEST_TOO_LARGE: Request body exceeds limit");
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    throw new Error("AGENT_SANDBOX_RUNNER_CONTENT_TYPE_INVALID: JSON content type is required");
  }
  const body = await readBody(request);
  try {
    return JSON.parse(Buffer.from(body).toString("utf8"));
  } catch (error) {
    throw new Error("AGENT_SANDBOX_RUNNER_JSON_INVALID: Request body is not valid JSON", {
      cause: error,
    });
  }
}

function requiredPath(url: URL): string {
  const path = url.searchParams.get("path");
  if (!path) throw new Error("AGENT_SANDBOX_RUNNER_PATH_INVALID: File path is required");
  return path;
}

// The runner appends this line to a command's stderr; an internal file operation quotes that stderr.
const PROCESS_LIMIT_LINE = new RegExp(`(?:^|\\n)${SANDBOX_PROCESS_LIMIT_CODE}:`, "u");

function requestError(error: unknown): boolean {
  return error instanceof Error && /^AGENT_SANDBOX_RUNNER_(?:ATTACHMENT_INVALID|CONNECTOR_(?:PROFILE_UNKNOWN|REQUEST_INVALID)|CONTENT|INSTANCE|JSON|PATH|PROCESS|REQUEST|SCOPE|SESSION|SKILLS_INVALID)/u
    .test(error.message);
}

async function route(
  dependencies: ServerDependencies,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://sandbox-runner.internal");
  if (request.method === "GET" && url.pathname === "/health") {
    await dependencies.engine.health();
    sendJson(response, 200, { status: "ready" });
    return;
  }

  if (request.method === "POST" && url.pathname === `${SANDBOX_RUNNER_API_PREFIX}/sessions`) {
    const result = await dependencies.engine.createSession(
      parseCreateSandboxRequest(await readJson(request)),
    );
    sendJson(response, result.created ? 201 : 200, result);
    return;
  }

  if (
    request.method === "POST" &&
    url.pathname === `${SANDBOX_RUNNER_API_PREFIX}/connector-executions`
  ) {
    const controller = new AbortController();
    request.once("aborted", () => controller.abort());
    response.once("close", () => {
      if (!response.writableEnded) controller.abort();
    });
    const result = await dependencies.engine.runConnector(
      parseConnectorExecutionRequest(await readJson(request)),
      controller.signal,
    );
    sendJson(response, 200, result);
    return;
  }

  const processMatch = PROCESS_ROUTE.exec(url.pathname);
  const skillMatch = new RegExp(`^${SANDBOX_RUNNER_API_PREFIX}/sessions/([^/]+)/skills$`, "u").exec(url.pathname);
  if (request.method === "POST" && skillMatch) {
    const controller = new AbortController();
    request.once("aborted", () => controller.abort());
    response.once("close", () => { if (!response.writableEnded) controller.abort(); });
    const result = await dependencies.engine.syncSkills(
      parseSandboxSessionId(decodeURIComponent(skillMatch[1]!)), parseSkillSyncRequest(await readJson(request)),
      controller.signal,
    );
    sendJson(response, 200, result);
    return;
  }
  if (request.method === "POST" && processMatch) {
    const sessionId = parseSandboxSessionId(decodeURIComponent(processMatch[1]!));
    const controller = new AbortController();
    request.once("aborted", () => controller.abort());
    response.once("close", () => {
      if (!response.writableEnded) controller.abort();
    });
    const result = await dependencies.engine.runProcess(
      sessionId,
      parseSandboxProcessRequest(await readJson(request)),
      controller.signal,
    );
    sendJson(response, 200, result);
    return;
  }

  const fileMatch = FILE_ROUTE.exec(url.pathname);
  if (fileMatch) {
    const sessionId = parseSandboxSessionId(decodeURIComponent(fileMatch[1]!));
    const path = requiredPath(url);
    if (request.method === "GET") {
      const content = await dependencies.engine.readFile(sessionId, path);
      if (content === null) return sendEmpty(response, 404);
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(content);
      return;
    }
    if (request.method === "PUT") {
      await dependencies.engine.writeFile(sessionId, path, await readBody(request));
      sendEmpty(response, 204);
      return;
    }
    if (request.method === "DELETE") {
      await dependencies.engine.removePath(
        sessionId,
        parseSandboxRemovePathRequest({
          force: url.searchParams.get("force") === "true",
          path,
          recursive: url.searchParams.get("recursive") === "true",
        }),
      );
      sendEmpty(response, 204);
      return;
    }
  }

  const stopMatch = STOP_ROUTE.exec(url.pathname);
  if (request.method === "POST" && stopMatch) {
    await dependencies.engine.stopSession(parseSandboxSessionId(decodeURIComponent(stopMatch[1]!)));
    sendEmpty(response, 204);
    return;
  }

  const toolsMatch = TOOL_ENVIRONMENT_ROUTE.exec(url.pathname);
  if (request.method === "DELETE" && toolsMatch) {
    await dependencies.engine.deleteToolEnvironment(
      parseSandboxWorkspaceId(decodeURIComponent(toolsMatch[1]!)),
    );
    sendEmpty(response, 204);
    return;
  }

  sendJson(response, 404, {
    code: "AGENT_SANDBOX_RUNNER_ROUTE_NOT_FOUND",
    message: "Runner route was not found",
  });
}

export function createSandboxRunnerServer(dependencies: ServerDependencies) {
  const active = new Set<Promise<void>>();
  let closing = false, closeTask: Promise<void> | undefined;
  const server = createServer((request, response) => {
    if (closing) {
      sendJson(response, 503, { code: "AGENT_SANDBOX_RUNNER_SHUTTING_DOWN", message: "Runner is stopping; this request was not started" });
      return;
    }
    const operation = route(dependencies, request, response).catch((error: unknown) => {
      // Housekeeping asked for running compute only and found none: an answer, not a failure to log.
      if (error instanceof Error && error.message.startsWith("AGENT_SANDBOX_RUNNER_SESSION_NOT_RUNNING:")) {
        if (!response.destroyed) sendJson(response, 409, { code: "AGENT_SANDBOX_RUNNER_SESSION_NOT_RUNNING", message: "Sandbox is not running" });
        return;
      }
      const invalidRequest = requestError(error);
      console.error("Sandbox runner request failed", {
        error,
        method: request.method,
        path: request.url,
      });
      if (response.destroyed) return;
      // Named for the model (#529): a file operation that could not fork says why, not just "failed".
      if (error instanceof Error && PROCESS_LIMIT_LINE.test(error.message)) {
        sendJson(response, 503, { code: SANDBOX_PROCESS_LIMIT_CODE, message: SANDBOX_PROCESS_LIMIT_MESSAGE });
        return;
      }
      // A program's answer larger than the runner keeps (#618): the caller tells a too large file from a failure.
      if (error instanceof Error && error.message.startsWith("AGENT_SANDBOX_RUNNER_OUTPUT_TOO_LARGE:")) {
        sendJson(response, 502, { code: "AGENT_SANDBOX_RUNNER_OUTPUT_TOO_LARGE", message: "Process output exceeds limit" });
        return;
      }
      if (error instanceof Error && error.message.startsWith("AGENT_SANDBOX_RUNNER_INSTANCE_STALE:")) {
        sendJson(response, 409, {
          code: "AGENT_SANDBOX_RUNNER_INSTANCE_STALE",
          message: "Окружение изменилось до запуска команды. Проверьте актуальные права группы",
        });
        return;
      }
      sendJson(response, invalidRequest ? 400 : 500, {
        code: invalidRequest
          ? "AGENT_SANDBOX_RUNNER_REQUEST_INVALID"
          : "AGENT_SANDBOX_RUNNER_OPERATION_FAILED",
        message: invalidRequest
          ? "Runner request is invalid"
          : "Runner operation failed; inspect sandbox-runner logs",
      });
    });
    active.add(operation);
    // The route boundary owns error reporting; shutdown waits for settlement, not for success.
    void operation.then(() => active.delete(operation), () => active.delete(operation));
  });
  return Object.assign(server, {
    closeAndDrain(): Promise<void> {
      closeTask ??= (async () => {
        closing = true;
        const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await closed;
        await Promise.allSettled([...active]);
      })();
      return closeTask;
    },
  });
}
