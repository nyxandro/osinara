/**
 * The confirmation cards of `manage_bitrix24` (#597).
 *
 * Export:
 * - `manageBitrix24Card`: the card of a call that waits for the owner's button.
 *
 * Only disconnecting asks for a button so far; the links of groups come with their step. The card states what
 * goes for good: the bot in Bitrix24 and every link of the groups.
 */
import type { ApprovalMessageInput } from "../host/cards.js";
import { AppError } from "../host/tools.js";
import { BITRIX24_DISCONNECT_CONSEQUENCE } from "./connector.js";

export function manageBitrix24Card(input: Record<string, unknown>): ApprovalMessageInput {
  if (input.action === "disconnect") {
    return { actionLabel: "отключение Битрикс24", consequence: BITRIX24_DISCONNECT_CONSEQUENCE, facts: [] };
  }
  throw new AppError("AGENT_APPROVAL_INPUT_INVALID", "Не удалось показать действие с подключением Битрикс24");
}
