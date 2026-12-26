/**
 * Stable operational CLI command adapters.
 *
 * Exports:
 * - `OperationalCommandOperations`: host guard plus status, doctor, logs, restart, and bootstrap actions.
 * - `createOperationalCommands`: validates arguments and host identity before exact actions.
 */
import type { CliOperation } from "./cli.js";
import { InstallerError } from "./errors.js";

const DEFAULT_LOG_LINES = 100;
const MAXIMUM_LOG_LINES = 200;

export interface OperationalCommandOperations {
  readonly assertHostPrerequisites: () => Promise<void>;
  readonly doctor: () => Promise<unknown>;
  readonly logs: (lines: number) => Promise<unknown>;
  readonly ownerBootstrap: () => Promise<unknown>;
  readonly restart: () => Promise<unknown>;
  readonly status: () => Promise<unknown>;
}

function requireNoArguments(command: string, args: readonly string[]): void {
  if (args.length !== 0) {
    throw new InstallerError(
      "OSINARA_CLI_ARGUMENT_INVALID",
      `Команде ${command} не нужны дополнительные слова: «${args.join(" ")}»`,
      { hint: `Запустите просто: osinara ${command}` },
    );
  }
}

function parseLogLines(args: readonly string[]): number {
  if (args.length === 0) return DEFAULT_LOG_LINES;
  const lines = args.length === 1 ? Number(args[0]) : Number.NaN;
  if (!Number.isInteger(lines) || lines < 1 || lines > MAXIMUM_LOG_LINES) {
    throw new InstallerError(
      "OSINARA_CLI_ARGUMENT_INVALID",
      `Количество строк журнала должно быть одним целым числом от 1 до ${MAXIMUM_LOG_LINES}`,
      { hint: `Например: osinara logs ${MAXIMUM_LOG_LINES}. Без числа покажутся последние ${DEFAULT_LOG_LINES}.` },
    );
  }
  return lines;
}

export function createOperationalCommands(
  operations: OperationalCommandOperations,
): Record<"doctor" | "logs" | "owner-bootstrap" | "restart" | "status", CliOperation> {
  return {
    doctor: async (args) => {
      requireNoArguments("doctor", args);
      await operations.assertHostPrerequisites();
      return await operations.doctor();
    },
    logs: async (args) => {
      const lines = parseLogLines(args);
      await operations.assertHostPrerequisites();
      return await operations.logs(lines);
    },
    "owner-bootstrap": async (args) => {
      requireNoArguments("owner-bootstrap", args);
      await operations.assertHostPrerequisites();
      return await operations.ownerBootstrap();
    },
    restart: async (args) => {
      requireNoArguments("restart", args);
      await operations.assertHostPrerequisites();
      return await operations.restart();
    },
    status: async (args) => {
      requireNoArguments("status", args);
      await operations.assertHostPrerequisites();
      return await operations.status();
    },
  };
}
