/**
 * Confirmation cards of the connectors' tools (#596).
 *
 * Exports:
 * - `ConnectorApprovalCard`, `ConnectorApprovalCards`: a tool's card function with the closing sentences its
 *   connector declared, by tool name.
 * - `connectorApprovalCards`: the cards of the loaded connectors.
 * - `connectorCardPrompt`: lays a connector's card out as the core lays out its own.
 *
 * A card's lines carry values of the model's input and the person confirms exactly what will run, so a line
 * that would start a new line or hide part of itself is refused, never altered; so is a closing sentence the
 * connector did not declare, because settling the confirmation could not take it off.
 */
import { AppError } from "../app-error.js";
import { BREAKS_A_CARD_LINE } from "../../connectors/host/contract.js";
import type { LoadedConnector } from "../../connectors/loaded-connectors.js";
import { buildApprovalMessage, type ApprovalMessageInput } from "./approval-message.js";

export interface ConnectorApprovalCard {
  readonly consequences: ReadonlySet<string>;
  readonly render: (input: Record<string, unknown>) => ApprovalMessageInput;
}

export type ConnectorApprovalCards = ReadonlyMap<string, ConnectorApprovalCard>;

export function connectorApprovalCards(connectors: readonly LoadedConnector[]): ConnectorApprovalCards {
  return new Map(connectors.flatMap(({ declaration, runtime }) => {
    const consequences = new Set(declaration.approvalConsequences);
    return Object.entries(runtime.approvalCards ?? {}).map(([toolName, render]) => [toolName, { consequences, render }] as const);
  }));
}

export function connectorCardPrompt(card: ConnectorApprovalCard, input: Record<string, unknown>): string {
  const message = card.render(input);
  const lines = [
    message.actionLabel ?? "",
    ...message.facts,
    ...(message.section ? [message.section.title, ...message.section.lines] : []),
  ];
  const brokenLine = lines.some((line) => BREAKS_A_CARD_LINE.test(line));
  if (brokenLine || (message.consequence !== undefined && !card.consequences.has(message.consequence))) {
    throw new AppError(
      "AGENT_CONNECTOR_CARD_INVALID",
      "Не удалось показать подтверждение этого действия: в его описании есть недопустимые символы. Повторите запрос другими словами",
    );
  }
  return buildApprovalMessage(message);
}
