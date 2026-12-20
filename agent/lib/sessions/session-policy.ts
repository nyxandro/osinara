/**
 * Durable session rotation policy.
 *
 * Exports:
 * - `SessionRotationState`: persisted fields used by the decision.
 * - `continuationTokenForGeneration`: preserves generation-zero compatibility.
 * - `sessionNeedsRotation`: applies inactivity, manual, and pending-operation rules. A long
 *   conversation is not rotated by its turn count: history compaction keeps it in the context.
 * - `failureEndsConversation`: a failed turn whose cause every next message of the conversation
 *   would meet again; its session is then replaced, as a person cannot start a new one (#615).
 */
import { SESSION_INACTIVITY_DAYS } from "../../config.js";

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1_000;

export interface SessionRotationState {
  completedTurns: number;
  lastActivityAt: Date;
  now: Date;
  pendingOperation: boolean;
  rotationRequestedAt: Date | null;
}

export function continuationTokenForGeneration(baseToken: string, generation: number): string {
  // Generation zero keeps the original key, so a chat keeps its address across releases.
  return generation === 0 ? baseToken : `${baseToken}:osinara:${generation}`;
}

export function sessionNeedsRotation(state: SessionRotationState): boolean {
  // An approval or authorization must resume the exact session that requested it.
  if (state.pendingOperation) return false;

  const inactivityCutoff = state.now.getTime() - SESSION_INACTIVITY_DAYS * MILLISECONDS_PER_DAY;
  return state.rotationRequestedAt !== null || state.lastActivityAt.getTime() < inactivityCutoff;
}

/**
 * Both fail on the history itself, not on the message: the conversation is too long to compact, or
 * too long for the model's window. On 20.12.2026 a chat failed every message with the first of them,
 * and nothing a person could do started a new conversation (#615).
 */
const CONVERSATION_ENDING_FAILURES: ReadonlySet<string> = new Set([
  "AGENT_COMPACTION_OUTPUT_TOO_LARGE",
  "AGENT_MODEL_CONTEXT_OVERFLOW",
]);

export function failureEndsConversation(code: string): boolean {
  return CONVERSATION_ENDING_FAILURES.has(code);
}
