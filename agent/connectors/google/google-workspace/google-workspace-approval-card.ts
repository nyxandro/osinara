/**
 * The confirmation card of a Google Workspace command that opens the person's data to others.
 *
 * Export:
 * - `googleWorkspaceApprovalCard`: decoded service, command, flags and parameters plus the exact command,
 *   from the same argv that will run.
 *
 * Only such a command still asks for the owner's button (`isGoogleWorkspaceAccessGrant`); every other change
 * runs on the person's request. The exact argv stays on the card, escaped, so an approval can always be checked
 * against what will run, and a multi-line argument (an email body, for one) never adds a line.
 */
import {
  type ApprovalMessageInput,
  escapeApprovalText,
  genericApprovalFacts,
  readableApprovalValue,
  sanitizeApprovalLine,
} from "../../host/cards.js";
import { AppError } from "../../host/tools.js";
import { GOOGLE_WORKSPACE_CONSEQUENCE } from "../connector.js";

function requireArgv(input: Record<string, unknown>): string[] {
  const argv = input.argv;
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((item) => typeof item === "string")) {
    throw new AppError(
      "AGENT_APPROVAL_INPUT_INVALID",
      "Не удалось показать параметры команды Google Workspace",
    );
  }
  return argv;
}

function serviceLabel(service: string): string {
  const escaped = escapeApprovalText(service);
  return escaped.charAt(0).toUpperCase() + escaped.slice(1);
}

/** Renders `--flag value` pairs as readable lines; `--params` is decoded separately. */
function flagFacts(argv: readonly string[]): string[] {
  const facts: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (!item.startsWith("--") || item === "--params" || item.startsWith("--params=")) continue;
    const value = argv[index + 1];
    // A value-arity flag whose value is missing must not be reported as an enabled switch.
    const readable = value === undefined || value.startsWith("--")
      ? "указан"
      : readableApprovalValue(value);
    if (readable !== null) facts.push(`${sanitizeApprovalLine(item.slice(2))}: ${readable}`);
  }
  return facts;
}

/** Every `--params` payload, in both the separate and the inline `--params=` form. */
function parameterPayloads(argv: readonly string[]): string[] {
  const payloads: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (item === "--params") {
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith("--")) payloads.push(value);
      continue;
    }
    if (item.startsWith("--params=")) payloads.push(item.slice("--params=".length));
  }
  return payloads;
}

function decodedParameterFacts(argv: readonly string[]): string[] {
  // Every payload is rendered: showing only the first would describe one action while another runs.
  return parameterPayloads(argv).flatMap((raw) => {
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      // An undecodable payload is not an error: the exact command below still shows it verbatim.
      return [];
    }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return [];
    return genericApprovalFacts(decoded as Record<string, unknown>);
  });
}

function googleWorkspaceFacts(input: Record<string, unknown>): string[] {
  const argv = requireArgv(input);
  const [service, ...rest] = argv;
  const flagIndex = rest.findIndex((item) => item.startsWith("-"));
  const command = (flagIndex === -1 ? rest : rest.slice(0, flagIndex)).map(escapeApprovalText).join(" ");
  return [
    `Сервис: ${serviceLabel(service!)}`,
    ...(command ? [`Команда: ${command}`] : []),
    ...flagFacts(argv),
    ...decodedParameterFacts(argv),
    // The exact argv stays visible so an approval can always be checked against what will run.
    // A multi-line argument (an email body, for example) is escaped, never allowed to add a line.
    `Точная команда: ${argv.map(escapeApprovalText).join(" ")}`,
  ];
}

export function googleWorkspaceApprovalCard(input: Record<string, unknown>): ApprovalMessageInput {
  return {
    actionLabel: "открытие доступа к данным Google",
    consequence: GOOGLE_WORKSPACE_CONSEQUENCE,
    facts: googleWorkspaceFacts(input),
  };
}
