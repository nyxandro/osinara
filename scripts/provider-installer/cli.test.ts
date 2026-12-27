/**
 * Osinara CLI routing tests.
 *
 * Constructs covered:
 * - `runCli`: routes every declared command, prints for people or as JSON, maps outcomes to exit codes.
 * - Failures: stable code and hint on the screen, technical causes in the log.
 */
import { describe, expect, it, vi } from "vitest";

import { CLI_COMMANDS, runCli, type CliCommand, type CliDependencies, type CliOperation } from "./cli.js";
import { InstallerError } from "./errors.js";

const LOG_PATH = "/var/log/osinara-install.log";

function dependencies(operations: Partial<Record<CliCommand, CliOperation>> = {}) {
  const log = { path: LOG_PATH, redact: vi.fn(), write: vi.fn() };
  const writeError = vi.fn<(message: string) => void>();
  const writeOutput = vi.fn<(message: string) => void>();
  const value: CliDependencies = {
    log,
    now: () => new Date("2026-12-24T12:00:00Z"),
    operations,
    writeError,
    writeOutput,
  };
  return { log, value, writeError, writeOutput };
}

describe("osinara CLI routing", () => {
  it.each(CLI_COMMANDS)("routes %s to its adapter and prints the raw result with --json", async (command) => {
    const result = { code: "TEST_OK", checks: [{ ok: true, title: "t" }], url: "https://t.me/b?start=c" };
    const operation = vi.fn<CliOperation>().mockResolvedValue(result);
    const { value, writeOutput } = dependencies({ [command]: operation });

    await expect(runCli([command, "20", "--json"], value)).resolves.toBe(0);

    expect(operation).toHaveBeenCalledWith(["20"]);
    expect(writeOutput.mock.calls).toEqual([[JSON.stringify(result)]]);
  });

  it("prints a readable result without --json", async () => {
    const { value, writeOutput } = dependencies({
      status: async () => ({ address: "https://bot.example.com", code: "OSINARA_STATUS_OK", healthy: true }),
    });

    await expect(runCli(["status"], value)).resolves.toBe(0);

    const printed = writeOutput.mock.calls[0]?.[0] ?? "";
    expect(printed).toContain("https://bot.example.com");
    expect(printed).not.toMatch(/[{}]|OSINARA_STATUS_OK/u);
  });

  it.each([["install"], ["install", "--json"]])("adds nothing after an installation: %s %s", async (...argv) => {
    const { value, writeOutput } = dependencies({ install: async () => undefined });
    await expect(runCli(argv, value)).resolves.toBe(0);
    expect(writeOutput).not.toHaveBeenCalled();
  });

  it.each([[["doctor"]], [["doctor", "--json"]]])("exits with a failure when a check did not pass: %s", async (argv) => {
    const { value } = dependencies({
      doctor: async () => ({ checks: [{ ok: true, title: "a" }, { ok: false, title: "b" }], code: "X" }),
    });
    await expect(runCli(argv, value)).resolves.toBe(1);
  });

  it.each([[[]], [["help"]], [["--help"]], [["-h"]], [["restart", "--help"]]])(
    "explains every command and runs none for %j",
    async (argv: readonly string[]) => {
      const restart = vi.fn<CliOperation>();
      const { value, writeOutput } = dependencies({ restart });
      await expect(runCli(argv, value)).resolves.toBe(0);
      for (const command of CLI_COMMANDS) {
        expect(writeOutput.mock.calls[0]?.[0]).toMatch(new RegExp(`osinara ${command}.*[а-я]{4,}`, "u"));
      }
      expect(restart).not.toHaveBeenCalled();
    },
  );

  it("rejects an unknown command with a usage exit code", async () => {
    const { value, writeError } = dependencies();
    await expect(runCli(["destroy"], value)).resolves.toBe(2);
    expect(writeError).toHaveBeenCalledWith(expect.stringContaining("OSINARA_CLI_COMMAND_INVALID"));
  });

  it("does not claim success when an operational adapter is unavailable", async () => {
    const { value, writeError } = dependencies();
    await expect(runCli(["status"], value)).resolves.toBe(1);
    expect(writeError).toHaveBeenCalledWith(expect.stringContaining("OSINARA_CLI_OPERATION_UNAVAILABLE"));
  });
});

describe("osinara CLI failures", () => {
  const failing = (command: CliCommand, error: unknown) =>
    dependencies({ [command]: async () => { throw error; } });

  it("shows the code and the hint of a known failure and leaves the log alone", async () => {
    const { log, value, writeError } = failing("status", new InstallerError(
      "OSINARA_OPERATION_HOST_UNSUPPORTED", "Нужны права root", { hint: "Запустите через sudo" },
    ));

    await expect(runCli(["status"], value)).resolves.toBe(1);

    const printed = writeError.mock.calls[0]?.[0] ?? "";
    expect(printed).toContain("OSINARA_OPERATION_HOST_UNSUPPORTED");
    expect(printed).toContain("Запустите через sudo");
    expect(printed).not.toContain(LOG_PATH);
    expect(log.write).not.toHaveBeenCalled();
  });

  it.each([
    ["an unexpected error", new TypeError("x is not a function")],
    ["a known error with a technical cause", new InstallerError("OSINARA_TEST", "Не вышло", {
      cause: new Error("x is not a function"),
    })],
  ])("sends %s to the log and names the file", async (_name, error) => {
    const { log, value, writeError } = failing("restart", error);

    await expect(runCli(["restart"], value)).resolves.toBe(1);

    expect(log.write).toHaveBeenCalledWith("COMMAND_FAILED", { command: "restart", error });
    expect(writeError.mock.calls[0]?.[0]).toContain(LOG_PATH);
    expect(writeError.mock.calls[0]?.[0]).not.toContain("x is not a function");
  });

  it("always names the log of a failed installation, but not when the person stopped it", async () => {
    const failed = failing("install", new InstallerError("OSINARA_TEST", "Не вышло"));
    await expect(runCli(["install"], failed.value)).resolves.toBe(1);
    expect(failed.writeError.mock.calls[0]?.[0]).toContain(LOG_PATH);

    const stopped = failing("install", new InstallerError("OSINARA_INSTALL_CANCELLED", "Ввод прерван"));
    await expect(runCli(["install"], stopped.value)).resolves.toBe(1);
    expect(stopped.writeError.mock.calls[0]?.[0]).not.toContain(LOG_PATH);
    expect(stopped.log.write).not.toHaveBeenCalled();
  });
});
