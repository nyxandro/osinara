/**
 * Osinara CLI command router.
 *
 * Exports:
 * - `CLI_COMMANDS`: stable command surface.
 * - `runCli`: routes commands to injected adapters, prints results for people or as JSON, and maps
 *   failures to process exit codes.
 * - `unavailableOperation`: explicit fail-closed adapter for a command the build does not contain.
 */
import { formatCommandResult, isSuccessfulResult } from "./command-output.js";
import type { InstallLog } from "./contracts.js";
import { describeError, InstallerError, isInstallerError } from "./errors.js";
import { HostCommandError } from "./process-runner.js";
import { formatFailure } from "./terminal-output.js";

export const CLI_COMMANDS = [
  "install",
  "status",
  "config",
  "doctor",
  "logs",
  "restart",
  "owner-bootstrap",
] as const;

export type CliCommand = (typeof CLI_COMMANDS)[number];
export type CliOperation = (args: readonly string[]) => Promise<unknown>;

export interface CliDependencies {
  /** Receives what the screen does not show: stacks and foreign causes. */
  readonly log: InstallLog;
  readonly now?: () => Date;
  readonly operations: Partial<Record<CliCommand, CliOperation>>;
  readonly writeError: (message: string) => void;
  readonly writeOutput: (message: string) => void;
}

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const HELP_FLAGS: readonly string[] = ["help", "--help", "-h"];
const JSON_FLAG = "--json";

const COMMAND_SUMMARIES: Readonly<Record<CliCommand, readonly [usage: string, summary: string]>> = {
  config: ["config", "сменить поставщика модели, модель или ключи"],
  doctor: ["doctor", "проверить всё по очереди и подсказать, что исправить"],
  install: ["install", "установить Osinara или продолжить прерванную установку"],
  logs: ["logs [СТРОК]", "показать последние записи журнала: 100 строк или сколько укажете, до 200"],
  "owner-bootstrap": ["owner-bootstrap", "выдать новую ссылку, по которой владелец подключается к боту"],
  restart: ["restart", "перезапустить Osinara; данные сохраняются"],
  status: ["status", "показать, работает ли Osinara, её версию, адрес и модель"],
};

function help(): string {
  const width = Math.max(...Object.values(COMMAND_SUMMARIES).map(([usage]) => usage.length));
  return [
    "Использование: osinara КОМАНДА",
    "",
    ...CLI_COMMANDS.map((command) => {
      const [usage, summary] = COMMAND_SUMMARIES[command];
      return `  osinara ${usage.padEnd(width)}  ${summary}`;
    }),
    "",
    `Ключ ${JSON_FLAG} выводит результат для программ, а не для чтения.`,
  ].join("\n");
}

function isCliCommand(value: string): value is CliCommand {
  return (CLI_COMMANDS as readonly string[]).includes(value);
}

export function unavailableOperation(command: CliCommand): CliOperation {
  return async () => {
    throw new InstallerError(
      "OSINARA_CLI_OPERATION_UNAVAILABLE",
      `Команда «${command}» не вошла в эту сборку программы`,
      { hint: "Установите программу osinara заново командой установки: данные она не затронет." },
    );
  };
}

/** True when the chain holds an error whose text is technical and therefore absent from the screen. */
function hidesDetails(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current = error;
  while (isInstallerError(current) && !visited.has(current)) {
    // What the command itself said is kept in a field of the error and never shown.
    if (current instanceof HostCommandError) return true;
    visited.add(current);
    current = current.cause;
  }
  return current !== undefined && !visited.has(current);
}

export async function runCli(
  argv: readonly string[],
  dependencies: CliDependencies,
): Promise<number> {
  const { log, now = () => new Date(), operations, writeError, writeOutput } = dependencies;
  const asJson = argv.includes(JSON_FLAG);
  const [command, ...args] = argv.filter((argument) => argument !== JSON_FLAG);
  if (command === undefined || [command, ...args].some((argument) => HELP_FLAGS.includes(argument))) {
    writeOutput(help());
    return 0;
  }
  if (!isCliCommand(command)) {
    writeError(formatFailure(new InstallerError(
      "OSINARA_CLI_COMMAND_INVALID",
      `Команды «${command}» нет`,
      { hint: "Список команд покажет: osinara help" },
    )));
    return EXIT_USAGE;
  }

  try {
    const result = await (operations[command] ?? unavailableOperation(command))(args);
    const printed = asJson ? JSON.stringify(result) : formatCommandResult(command, result, now());
    if (printed) writeOutput(printed);
    return isSuccessfulResult(command, result) ? 0 : EXIT_FAILED;
  } catch (error) {
    // An installation has its whole course in the log, so the file helps even without a hidden cause.
    const logged = describeError(error).code !== "OSINARA_INSTALL_CANCELLED"
      && (command === "install" || hidesDetails(error));
    if (logged) log.write("COMMAND_FAILED", { command, error });
    writeError(formatFailure(error, logged ? log.path : undefined));
    return EXIT_FAILED;
  }
}
