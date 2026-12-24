/**
 * Channel lifecycle of a wake-up turn inside its chat's own conversation.
 *
 * Exports:
 * - `isConversationWakeupTurn`: whether the current turn was started by a wake-up, or brings a background
 *   task's question or outcome (#519): both answer no message of a person and behave alike in the chat.
 * - `admitConversationWakeupTurn`: binds the starting turn to its run.
 * - `WakeupTurnEnd`, `finishConversationWakeupTurn`: closes the run when the turn completes, fails, or is cancelled.
 *
 * A wake-up turn otherwise behaves as an ordinary turn of that conversation: its final answer is
 * delivered, recorded in the chat history, and routed like any other.
 */
import type { SessionContext } from "../../runtime/context.js";

import { applicationSessionId } from "../sessions/session-context.js";
import { conversationWakeupRunRepository } from "./conversation-wakeup-run-repository.js";
import { conversationWakeupRunId } from "./conversation-wakeup-turn.js";
import { backgroundTaskEventIdOf } from "../background-tasks/background-task-session.js";

type TurnContext = Pick<SessionContext, "session">;

export function isConversationWakeupTurn(ctx: { readonly session: { readonly auth: SessionContext["session"]["auth"]; readonly parent?: unknown } }): boolean {
  return !ctx.session.parent && (conversationWakeupRunId(ctx.session.auth) !== null || backgroundTaskEventIdOf(ctx) !== null);
}

export async function admitConversationWakeupTurn(ctx: TurnContext): Promise<void> {
  const runId = conversationWakeupRunId(ctx.session.auth);
  if (ctx.session.parent || runId === null) return;
  await conversationWakeupRunRepository.admitTurn({
    applicationSessionId: applicationSessionId(ctx),
    agentSessionId: ctx.session.id,
    agentTurnId: ctx.session.turn.id,
    runId,
  });
}

/**
 * `withdrawn`: the turn was cancelled because its person or chat lost access (#642). `askedPerson`: it stopped at a button the
 * person has to press, and that card is what they got from it.
 */
export type WakeupTurnEnd =
  | { readonly askedPerson: boolean; readonly kind: "ended" }
  | { readonly kind: "withdrawn" }
  | { readonly code: string; readonly kind: "failed" };

export async function finishConversationWakeupTurn(ctx: TurnContext, end: WakeupTurnEnd): Promise<void> {
  const runId = conversationWakeupRunId(ctx.session.auth);
  if (ctx.session.parent || runId === null) return;
  const finished = await conversationWakeupRunRepository.finishTurn({
    applicationSessionId: applicationSessionId(ctx),
    completedAt: new Date(),
    agentSessionId: ctx.session.id,
    agentTurnId: ctx.session.turn.id,
    end,
    runId,
  });
  // A replayed terminal event finds its run already closed; the first one did the work.
  if (!finished) console.info(JSON.stringify({ code: "AGENT_CONVERSATION_WAKEUP_RUN_ALREADY_CLOSED", runId }));
}
