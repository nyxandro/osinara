/**
 * Confirmation cards of a person whose access the owner has closed (#642).
 *
 * Export:
 * - `withdrawPersonApprovals`: ends the actions that wait for the person's button in the family's groups.
 *
 * Their private chat needs nothing: its sessions end with the membership, and a press there is refused. A group's session
 * belongs to the family, so a card nobody may press any more would keep it waiting forever and fail at every sweep of
 * unanswered cards. The waiting turn fails, its session closes as after any failed action, and the card loses its buttons.
 */
import { callTelegramApi } from "../../runtime/telegram/api.js";
import { linkPreviewOptions } from "../../runtime/telegram/link-preview.js";
import { failWaitingTurn, findWaitingTurn, inJournalTransaction } from "../../runtime/turn/journal-repository.js";

import { TELEGRAM_API_REQUEST_TIMEOUT_MS } from "../../config.js";
import { database } from "../database.js";
import { sessionLifecycleEventRepository } from "../sessions/session-lifecycle-event-repository.js";
import { telegramHitlApprovalRepository } from "./approval-repository.js";
import { boundSettledPrompt, settledPromptText } from "./settled-prompt.js";

const TELEGRAM_MESSAGE_MAX_CHARACTERS = 4_096;
const WITHDRAWN_RESOLUTION = "Доступ этого человека закрыт.\nДействие не выполнено.";

interface WaitingCard {
  readonly agent_session_id: string;
  readonly application_session_id: string;
  readonly prompt_text: string | null;
  readonly telegram_chat_id: string;
  readonly telegram_message_id: string;
}

export type CardEdit = (body: {
  readonly chat_id: string;
  readonly message_id: number;
  readonly reply_markup: { readonly inline_keyboard: readonly never[] };
  readonly text: string;
}) => Promise<{ readonly ok: boolean }>;

const editCard: CardEdit = async (body) => await callTelegramApi({
  body: { ...linkPreviewOptions(body.text), ...body },
  botToken: process.env.TELEGRAM_BOT_TOKEN,
  fetch: (request, init) => fetch(request, { ...init, signal: AbortSignal.timeout(TELEGRAM_API_REQUEST_TIMEOUT_MS) }),
  method: "editMessageText",
});

function withdrawnCardText(prompt: string): string {
  const settled = boundSettledPrompt(settledPromptText(prompt), TELEGRAM_MESSAGE_MAX_CHARACTERS - WITHDRAWN_RESOLUTION.length - 2);
  return `${settled}\n\n${WITHDRAWN_RESOLUTION}`;
}

/** The card is only a trace of a decision already taken: Telegram's refusal is logged and undoes nothing. */
async function closeCard(card: WaitingCard, edit: CardEdit): Promise<void> {
  if (card.prompt_text === null) return;
  const failed = (error: string) => console.error(JSON.stringify({ code: "AGENT_APPROVAL_WITHDRAWN_CARD_EDIT_FAILED", error }));
  try {
    const edited = await edit({
      chat_id: card.telegram_chat_id,
      message_id: Number(card.telegram_message_id),
      reply_markup: { inline_keyboard: [] },
      text: withdrawnCardText(card.prompt_text),
    });
    if (!edited.ok) failed("Telegram refused to edit the card");
  } catch (error) {
    failed(error instanceof Error ? error.message : String(error));
  }
}

export async function withdrawPersonApprovals(
  person: { readonly familyId: string; readonly telegramUserId: string },
  edit: CardEdit = editCard,
): Promise<number> {
  const cards = (await database().query<WaitingCard>(
    `SELECT approval.agent_session_id, approval.application_session_id::text, approval.prompt_text,
            approval.telegram_chat_id, approval.telegram_message_id::text
       FROM telegram_hitl_approvals AS approval
       JOIN conversation_sessions AS session ON session.id = approval.application_session_id
       JOIN telegram_groups AS chat ON chat.id = session.group_id
      WHERE session.family_id = $1 AND chat.type = 'family_private' AND session.retired_at IS NULL
        AND approval.expected_telegram_user_id = $2 AND approval.consumed_at IS NULL`,
    [person.familyId, person.telegramUserId],
  )).rows;
  const sessions = new Map(cards.map((card) => [card.application_session_id, card.agent_session_id]));
  for (const [applicationSessionId, agentSessionId] of sessions) {
    await inJournalTransaction(database(), async (client) => {
      const waiting = await findWaitingTurn(client, agentSessionId);
      if (waiting === null) return;
      await failWaitingTurn(client, waiting.id, {
        errorCode: "AGENT_TURN_ACCESS_REVOKED",
        errorMessage: "The person's access was closed while their confirmation was awaited",
      });
    });
    await sessionLifecycleEventRepository.recordTurnFailed(applicationSessionId, agentSessionId, false);
    await telegramHitlApprovalRepository.clearForAgentSession(applicationSessionId, agentSessionId);
  }
  await Promise.all(cards.map((card) => closeCard(card, edit)));
  return sessions.size;
}
