/**
 * Privileged subprocess runner tests.
 *
 * Constructs covered:
 * - `runHostCommand`: output, failures told apart by code, redacted diagnostics, timeout and abort.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { InstallerError } from "./errors.js";
import { HostCommandError, runHostCommand } from "./process-runner.js";

const temporaryDirectories: string[] = [];

function node(script: string, options: Partial<Parameters<typeof runHostCommand>[0]> = {}): Promise<Buffer> {
  return runHostCommand({ args: ["-e", script], command: process.execPath, timeoutMs: 10_000, ...options });
}

async function failureOf(run: Promise<unknown>): Promise<HostCommandError> {
  const error = await run.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(HostCommandError);
  return error as HostCommandError;
}

/** A path the child creates once it is ready, so that tests never signal a half-started process. */
function marker(): string {
  const directory = mkdtempSync(join(tmpdir(), "osinara-runner-"));
  temporaryDirectories.push(directory);
  return join(directory, "ready");
}

async function appears(path: string): Promise<void> {
  while (!existsSync(path)) await new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.useRealTimers();
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { force: true, recursive: true });
});

describe("runHostCommand", () => {
  it("passes the input through and returns the output", async () => {
    const output = await node("process.stdin.pipe(process.stdout)", { stdin: Buffer.from("привет") });

    expect(output.toString("utf8")).toBe("привет");
  });

  it("keeps bounded stderr for the caller, without secrets, and out of the message for people", async () => {
    const error = await failureOf(node(
      "process.stderr.write('MODEL_API_KEY=super-secret-value\\nAuthorization: Bearer bearer-secret\\n' + 'x'.repeat(5000) + '\\nservice unhealthy\\n'); process.exit(7)",
    ));

    expect(error).toBeInstanceOf(InstallerError);
    expect(error).toMatchObject({
      code: "OSINARA_INSTALL_HOST_COMMAND_FAILED",
      command: process.execPath,
      exitCode: 7,
      signal: null,
      timedOut: false,
    });
    expect(error.stderr).toContain("service unhealthy");
    expect(error.stderr).toContain("[СКРЫТО]");
    expect(error.stderr).not.toMatch(/super-secret-value|bearer-secret/u);
    expect(error.stderr.length).toBeLessThan(3_000);
    expect(error.message).not.toContain("service unhealthy");
  });

  it("tells a program that is not installed from one that failed", async () => {
    const error = await failureOf(runHostCommand({
      args: [],
      command: "osinara-no-such-program",
      timeoutMs: 1_000,
    }));

    expect(error).toMatchObject({ code: "OSINARA_INSTALL_HOST_COMMAND_MISSING", exitCode: null });
    expect(error.cause).toMatchObject({ code: "ENOENT" });
  });

  it("reports the exit code of a command that never read its input", async () => {
    const error = await failureOf(node("process.exit(3)", { stdin: Buffer.alloc(4 * 1024 * 1024) }));

    expect(error.exitCode).toBe(3);
  });

  it("refuses unbounded output", async () => {
    const error = await failureOf(node("process.stdout.write('x'.repeat(3 * 1024 * 1024)); setInterval(() => {}, 1000)"));

    expect(error).toMatchObject({ code: "OSINARA_INSTALL_HOST_COMMAND_FAILED", timedOut: false });
  });

  it("stops a command that runs out of time and keeps its last words", async () => {
    const error = await failureOf(node(
      "process.stderr.write('waiting for lock'); setInterval(() => {}, 1000)",
      { timeoutMs: 700 },
    ));

    expect(error).toMatchObject({ stderr: "waiting for lock", timedOut: true });
  });

  it("does not wait for grandchildren that keep the output of a stopped command open", async () => {
    const startedAt = performance.now();
    const error = await failureOf(runHostCommand({
      args: ["-c", "sleep 8 & wait"],
      command: "sh",
      timeoutMs: 200,
    }));

    expect(error.timedOut).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it("asks an aborted command to stop and rejects with the reason of the abort", async () => {
    const ready = marker();
    const stopped = `${ready}.stopped`;
    const controller = new AbortController();
    const reason = new InstallerError("OSINARA_INSTALL_CANCELLED", "Установка остановлена");
    const running = node(
      `const fs = require("node:fs");
      process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(stopped)}, ""); process.exit(0); });
      setInterval(() => {}, 1000);
      fs.writeFileSync(${JSON.stringify(ready)}, "");`,
      { signal: controller.signal },
    );
    await appears(ready);
    controller.abort(reason);

    await expect(running).rejects.toBe(reason);
    expect(existsSync(stopped)).toBe(true);
  });

  it("kills an aborted command that ignores the request, but only after the grace period", async () => {
    const ready = marker();
    const controller = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let ended = false;
    const running = node(
      `process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
      require("node:fs").writeFileSync(${JSON.stringify(ready)}, "");`,
      { signal: controller.signal, timeoutMs: 600_000 },
    ).finally(() => { ended = true; });
    await appears(ready);
    controller.abort(new Error("stop"));

    vi.advanceTimersByTime(4_999);
    for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(ended).toBe(false);
    vi.advanceTimersByTime(1);
    await expect(running).rejects.toThrow("stop");
  });

  it("does not start anything after an abort", async () => {
    const ready = marker();

    await expect(node(`require("node:fs").writeFileSync(${JSON.stringify(ready)}, "")`, {
      signal: AbortSignal.abort(new Error("stop")),
    })).rejects.toThrow("stop");
    expect(existsSync(ready)).toBe(false);
  });
});
