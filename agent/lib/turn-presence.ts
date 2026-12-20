/**
 * Whether a person is behind the current turn (#596).
 *
 * Exports:
 * - `TurnPresence`: `live` — a person in the conversation; `wakeup` — a wake-up in the conversation (#618): the
 *   person's own task going on without them, which acts as a live turn does; `scenario` — a run by schedule or the
 *   turn that brings a background task's result, nobody there to see it; `delegated` — a delegated child or a
 *   background task's own turn, which mostly read untrusted pages.
 * - `turnPresence`: the presence of a running turn.
 * - `resolvePresence`: the same before a model step, when the surface is resolved: the channel names a
 *   delegated child, and a button pressed inside a scenario reads as live until its tool runs — every tool
 *   checks `turnPresence` again when it runs.
 *
 * The order matters: a delegated child started inside a scenario is still delegated, and a wake-up is named before
 * the scenario marks, which it also carries. Two independent marks name a scenario. The turn kind survives a button
 * press inside a scenario, whose continuation runs under the presser's auth; the auth attributes mark a scenario's
 * own turns. A wake-up's continuation is named by the schedule the parked button was tied to, never by the turn kind
 * alone: a background task's result runs as a wake-up kind of turn too. Every mark comes from auth the application
 * built from verified records: a model cannot set them.
 */
import type { DynamicResolveContext, SessionAuth, SessionContext } from "../runtime/context.js";

import { scheduledRunId } from "./agent-schedules/scheduled-session.js";
import { BACKGROUND_TASK_CHANNEL_KIND, backgroundTaskEventIdOf, isBackgroundTaskSession } from "./background-tasks/background-task-session.js";
import { CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE, conversationWakeupRunId } from "./conversation-wakeups/conversation-wakeup-turn.js";
import { isRestrictedChildTurn } from "./restricted-child-turn.js";

export type TurnPresence = "delegated" | "live" | "scenario" | "wakeup";

export function turnPresence(session: Pick<SessionContext["session"], "auth" | "parent" | "turn">): TurnPresence {
  if (isRestrictedChildTurn(session)) return "delegated";
  if (wakeupMarked(session.auth)) return "wakeup";
  const kind = session.turn.kind;
  return kind === "scheduled" || kind === "wakeup" || scenarioMarked(session.auth) ? "scenario" : "live";
}

/** A wake-up's own turn, or the continuation of a button that wake-up parked on (`approval-auth.ts`). */
function wakeupMarked(auth: SessionAuth): boolean {
  if (conversationWakeupRunId(auth) !== null) return true;
  const attributes = auth.current?.attributes;
  const scheduleId = attributes?.[CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE];
  return attributes?.telegramApprovalContinuation === "true" && typeof scheduleId === "string" && scheduleId !== "";
}

function scenarioMarked(auth: SessionAuth): boolean {
  const carrier = { session: { auth } };
  return scheduledRunId(carrier) !== null || backgroundTaskEventIdOf(carrier) !== null;
}

export function resolvePresence(ctx: Pick<DynamicResolveContext, "channel" | "session">): TurnPresence {
  const kind = ctx.channel.kind;
  if (kind === "subagent" || kind === BACKGROUND_TASK_CHANNEL_KIND || isBackgroundTaskSession(ctx)) return "delegated";
  if (wakeupMarked(ctx.session.auth)) return "wakeup";
  return scenarioMarked(ctx.session.auth) ? "scenario" : "live";
}
