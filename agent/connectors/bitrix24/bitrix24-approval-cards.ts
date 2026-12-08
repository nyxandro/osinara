/**
 * The confirmation cards of `manage_bitrix24` (#597).
 *
 * Export:
 * - `manageBitrix24Card`: the card of a call that waits for the owner's button.
 *
 * Linking a group and disconnecting ask for the button. A link's card names the group and the chat by the titles
 * in the call; the tool links only when they match the current ones, so the card shows what is linked. Its closing
 * sentences say what the rights let the group do.
 */
import { approvalFact, type ApprovalMessageInput } from "../host/cards.js";
import { AppError } from "../host/tools.js";
import { BITRIX24_DISCONNECT_CONSEQUENCE, bitrix24LinkConsequence } from "./connector.js";
import { manageBitrix24Input } from "./tools/manage-bitrix24-input.js";

function invalid(): AppError {
  return new AppError("AGENT_APPROVAL_INPUT_INVALID", "Не удалось показать действие с подключением Битрикс24");
}

export function manageBitrix24Card(input: Record<string, unknown>): ApprovalMessageInput {
  const parsed = manageBitrix24Input.safeParse(input);
  if (!parsed.success) throw invalid();
  const call = parsed.data;
  if (call.action === "disconnect") {
    return { actionLabel: "отключение Битрикс24", consequence: BITRIX24_DISCONNECT_CONSEQUENCE, facts: [] };
  }
  if (call.action !== "link") throw invalid();
  const consequence = bitrix24LinkConsequence(call);
  if (consequence === null) throw invalid();
  return {
    actionLabel: "связь Telegram-группы с чатом Битрикс24",
    consequence,
    facts: [
      ...approvalFact("Telegram-группа", `«${call.groupTitle}»`),
      ...approvalFact("Чат Битрикс24", `«${call.chatTitle}» (${call.chat})`),
      ...approvalFact("Писать", call.canWrite ? "да" : "нет"),
      ...approvalFact("Читать", call.canRead ? "да" : "нет"),
    ],
  };
}
