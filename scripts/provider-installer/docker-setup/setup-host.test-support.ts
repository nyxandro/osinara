/**
 * A server in memory for the tests of the Docker setup.
 *
 * Exports:
 * - `createTestHost`: files, installed commands and a clock that moves only by sleeping.
 * - `createTestLog`: remembers the events written to the installation log.
 * - `commandFailure` / `commandTimeout`: failed commands exactly as `runHostCommand` reports them.
 */
import type { HostCommandRunner, InstallLog } from "../contracts.js";
import { HostCommandError } from "../process-runner.js";
import type { SetupHost } from "./setup-host.js";

export interface TestHost extends SetupHost {
  readonly files: Map<string, string>;
}

export function createTestHost(input: {
  readonly executables?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
} = {}): TestHost {
  const files = new Map(Object.entries(input.files ?? {}));
  let clock = 0;
  return {
    createDirectory: async () => undefined,
    files,
    isExecutable: async (path) => input.executables?.includes(path) ?? false,
    listDirectory: async (path) => [...files.keys()]
      .filter((file) => file.startsWith(`${path}/`)).map((file) => file.slice(path.length + 1)),
    now: () => clock,
    readText: async (path) => files.get(path) ?? null,
    remove: async (path) => void files.delete(path),
    rename: async (from, to) => {
      const text = files.get(from);
      if (text === undefined) throw new Error(`no file ${from}`);
      files.delete(from);
      files.set(to, text);
    },
    sleep: async (milliseconds) => {
      clock += milliseconds;
    },
    writeText: async (path, text) => void files.set(path, text),
  };
}

export function createTestLog(): InstallLog & { readonly events: string[] } {
  const events: string[] = [];
  return { events, path: "/dev/null", redact: () => undefined, write: (event) => void events.push(event) };
}

export function commandFailure(command: string, stderr: string, exitCode = 100): HostCommandError {
  return new HostCommandError(
    "OSINARA_INSTALL_HOST_COMMAND_FAILED",
    `Команда ${command} завершилась с ошибкой (код ${exitCode})`,
    { command, exitCode, signal: null, stderr, timedOut: false },
  );
}

export function commandTimeout(command: string): HostCommandError {
  return new HostCommandError(
    "OSINARA_INSTALL_HOST_COMMAND_FAILED",
    `Команда ${command} не завершилась за 600 с и была остановлена`,
    { command, exitCode: null, signal: "SIGTERM", stderr: "", timedOut: true },
  );
}

export type CommandInput = Parameters<HostCommandRunner>[0];
