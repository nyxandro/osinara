/**
 * The long-task cards of the exact Telegram chat, resolved for every turn (#618).
 *
 * Export:
 * - `longTaskCardInstructions`: the chat's wake-ups with their assignment and state
 *   (`lib/conversation-wakeups/long-task-cards.ts`). The block is a system instruction here and rides in the turn tail
 *   at the transport boundary (`lib/prompt/turn-memory-projection.ts`), so it never stays in the history and a change
 *   of a task leaves the cached history intact.
 *
 * A failed read is said in the block itself: a turn that silently missed the cards could tell the person there is no
 * task going on.
 */
import {
  formatLongTaskCards,
  LONG_TASK_CARDS_UNAVAILABLE_BLOCK,
  longTaskCardsChatOf,
  longTaskCardsRepository,
} from "../lib/conversation-wakeups/long-task-cards.js";
import { errorCauseFields } from "../lib/error-cause.js";
import type { InstructionResolver } from "../runtime/prompt/turn-instructions.js";

export const longTaskCardInstructions: InstructionResolver = {
  name: "long-task-cards",
  async resolve(ctx) {
    const chat = longTaskCardsChatOf(ctx);
    if (chat === null) return null;
    let content: string | null;
    try {
      content = formatLongTaskCards(await longTaskCardsRepository.list(chat));
    } catch (error) {
      console.error(JSON.stringify({ code: "AGENT_LONG_TASK_CARDS_UNAVAILABLE", ...errorCauseFields(error) }));
      content = LONG_TASK_CARDS_UNAVAILABLE_BLOCK;
    }
    return content === null ? null : { content, role: "system" };
  },
};
