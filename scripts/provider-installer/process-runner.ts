/**
 * Bounded privileged subprocess runner.
 *
 * Exports:
 * - `SAFE_HOST_PATH`: the only command search path host commands run with.
 * - `HostCommandError`: a failed command with its exit data and redacted stderr for callers and the log.
 * - `runHostCommand`: runs one exact executable, returns bounded stdout, stops it on timeout or abort.
 */
import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import type { HostCommandRunner } from "./contracts.js";
import { InstallerError } from "./errors.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_DIAGNOSTIC_BYTES = 2 * 1024;
const DIAGNOSTIC_EDGE_BYTES = MAX_DIAGNOSTIC_BYTES / 2;
/** Compose cancels its work and apt finishes its current file on SIGTERM; this is their time for it. */
const TERMINATION_GRACE_MS = 5_000;
/** A stopped command may leave children holding its output open; the last lines get this long. */
const OUTPUT_DRAIN_MS = 250;
export const SAFE_HOST_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export type HostCommandErrorCode = "OSINARA_INSTALL_HOST_COMMAND_FAILED" | "OSINARA_INSTALL_HOST_COMMAND_MISSING";

export interface HostCommandFailure {
  readonly command: string;
  /** Null when the command never started or was ended by a signal. */
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Bounded and redacted; empty when the command said nothing. */
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** The message is for people; the English diagnostic stays in `stderr`, for classification and the log. */
export class HostCommandError extends InstallerError implements HostCommandFailure {
  public readonly command: string;
  public readonly exitCode: number | null;
  public readonly signal: NodeJS.Signals | null;
  public readonly stderr: string;
  public readonly timedOut: boolean;

  public constructor(
    code: HostCommandErrorCode,
    message: string,
    failure: HostCommandFailure,
    options?: ErrorOptions,
  ) {
    super(code, message, options);
    this.name = "HostCommandError";
    this.command = failure.command;
    this.exitCode = failure.exitCode;
    this.signal = failure.signal;
    this.stderr = failure.stderr;
    this.timedOut = failure.timedOut;
  }
}

function redactDiagnosticSecrets(value: string): string {
  return value
    .replace(
      /\b([A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?))\s*=\s*([^\s]+)/giu,
      "$1=[СКРЫТО]",
    )
    .replace(/\b(Bearer|Basic)\s+[^\s]+/giu, "$1 [СКРЫТО]")
    .replace(/:\/\/([^\s:/]+):([^\s@/]+)@/gu, "://$1:[СКРЫТО]@");
}

function boundedStderrDiagnostic(stderr: readonly Buffer[]): string {
  const bytes = Buffer.concat(stderr);
  // Preserve both command startup context and the terminal failure while bounding disclosure.
  const selected = bytes.byteLength <= MAX_DIAGNOSTIC_BYTES
    ? bytes
    : Buffer.concat([
        bytes.subarray(0, DIAGNOSTIC_EDGE_BYTES),
        Buffer.from("\n...[диагностика сокращена]...\n", "utf8"),
        bytes.subarray(-DIAGNOSTIC_EDGE_BYTES),
      ]);
  return redactDiagnosticSecrets(selected.toString("utf8")).trim();
}

function startFailure(command: string, error: unknown): HostCommandError {
  const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
  return new HostCommandError(
    missing ? "OSINARA_INSTALL_HOST_COMMAND_MISSING" : "OSINARA_INSTALL_HOST_COMMAND_FAILED",
    missing ? `На сервере нет нужной программы ${command}` : `Не удалось запустить программу ${command}`,
    { command, exitCode: null, signal: null, stderr: "", timedOut: false },
    { cause: error },
  );
}

function start(input: Parameters<HostCommandRunner>[0]): ChildProcessByStdio<Writable, Readable, Readable> {
  try {
    return spawn(input.command, [...input.args], {
      // Ambient Compose and application variables must never override validated --env-file values.
      env: input.env ?? { PATH: SAFE_HOST_PATH },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    // Some system refusals, such as an oversized argument list, are thrown instead of emitted.
    throw startFailure(input.command, error);
  }
}

/** SIGTERM first, SIGKILL to whoever ignores it. Returns the cleanup for a command that has ended. */
function terminate(child: ChildProcess): () => void {
  let kill: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  // "close" waits for every holder of the pipes, and an orphaned grandchild may hold them for hours.
  const drainOutput = (): void => {
    clearTimeout(kill);
    drain = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, OUTPUT_DRAIN_MS);
  };
  if (child.exitCode !== null || child.signalCode !== null) {
    drainOutput();
  } else {
    kill = setTimeout(() => child.kill("SIGKILL"), TERMINATION_GRACE_MS);
    child.once("exit", drainOutput);
    child.kill("SIGTERM");
  }
  return () => {
    clearTimeout(kill);
    clearTimeout(drain);
  };
}

/** An abort stops the command, waits until it has ended and rejects with the abort reason. */
export const runHostCommand: HostCommandRunner = async (input) => {
  input.signal?.throwIfAborted();
  const child = start(input);
  return await new Promise<Buffer>((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let timedOut = false;
    let settled = false;
    let stopTermination: (() => void) | undefined;

    const stop = (): void => {
      stopTermination ??= terminate(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, input.timeoutMs);
    input.signal?.addEventListener("abort", stop, { once: true });
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopTermination?.();
      input.signal?.removeEventListener("abort", stop);
      finish();
    };

    const collect = (target: Buffer[]) => (chunk: Buffer): void => {
      outputBytes += chunk.byteLength;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        return;
      }
      target.push(Buffer.from(chunk));
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error) => settle(() => reject(startFailure(input.command, error))));
    child.on("close", (exitCode, signal) => settle(() => {
      if (input.signal?.aborted) {
        reject(input.signal.reason);
        return;
      }
      if (!timedOut && outputBytes <= MAX_OUTPUT_BYTES && exitCode === 0) {
        resolve(Buffer.concat(stdout));
        return;
      }
      const reason = timedOut
        ? `не завершилась за ${Math.round(input.timeoutMs / 1_000)} с и была остановлена`
        : outputBytes > MAX_OUTPUT_BYTES
          ? "вывела слишком много данных и была остановлена"
          : exitCode === null
            ? "была прервана системой"
            : `завершилась с ошибкой (код ${exitCode})`;
      reject(new HostCommandError(
        "OSINARA_INSTALL_HOST_COMMAND_FAILED",
        `Команда ${input.command} ${reason}`,
        { command: input.command, exitCode, signal, stderr: boundedStderrDiagnostic(stderr), timedOut },
      ));
    }));
    // A command that ends without reading its input breaks this pipe. Its exit code tells the story.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input.stdin);
  });
};
