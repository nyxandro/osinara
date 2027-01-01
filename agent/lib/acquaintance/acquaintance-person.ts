/**
 * Whose acquaintance a turn is about (#660).
 *
 * Export:
 * - `acquaintancePersonOf`: the verified person of a live private turn, or null for a turn that adds nothing.
 *
 * A scenario, a wake-up, a background task and its result, a delegated child, the memory review, a group with its private
 * questions (`/me`) and the continuation of a confirmation get none: nobody has just written there, or others read it.
 */
import type { SessionAuth } from "../../runtime/context.js";

import { resolveSessionCaller } from "../session-auth.js";
import { isMemoryReviewSession } from "../memory-review/memory-review-session.js";
import { isPrivateQuestionSession } from "../private-questions/private-question-session.js";
import type { TurnPresence } from "../turn-presence.js";
import type { AcquaintancePerson } from "./acquaintance-repository.js";

export function acquaintancePersonOf(
  ctx: { readonly session: { readonly auth: SessionAuth; readonly id: string } },
  presence: TurnPresence,
): AcquaintancePerson | null {
  if (presence !== "live" || isMemoryReviewSession(ctx) || isPrivateQuestionSession(ctx)) return null;
  const caller = resolveSessionCaller(ctx);
  if (caller === null || caller.authenticator !== "telegram" || caller.principalType !== "user") return null;
  const { familyId, groupId, telegramApprovalContinuation, telegramChatId, telegramChatType } = caller.attributes;
  if (telegramChatType !== "private" || groupId !== undefined || telegramApprovalContinuation === "true") return null;
  if (typeof familyId !== "string" || typeof telegramChatId !== "string") return null;
  return { familyId, telegramChatId, userId: caller.principalId };
}
