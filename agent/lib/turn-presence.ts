/**
 * Whether a person is behind the current turn (#596).
 *
 * Exports:
 * - `TurnPresence`: `live` — a person in the conversation; `scenario` — a run by schedule, a wake-up or the
 *   turn that brings a background task's result, nobody there to see it; `delegated` — a delegated child or
 *   a background task's own turn, which mostly read untrusted pages.
 * - `turnPresence`: the presence of a running turn.
 * - `resolvePresence`: the same before a model step, when the surface is resolved: the channel names a
 *   delegated child, and a button pressed inside a scenario reads as live until its tool runs — every tool
 *   checks `turnPresence` again when it runs.
 *
 * The order matters: a delegated child started inside a scenario is still delegated. Two independent marks
 * name a scenario. The turn kind survives a button press inside a scenario, whose continuation runs under
 * the presser's auth; the auth attributes mark a scenario's own turns. Every mark comes from auth the
 * application built from verified records: a model cannot set them.
 */
import type { DynamicResolveContext, SessionAuth, SessionContext } from "../runtime/context.js";

import { scheduledRunId } from "./agent-schedules/scheduled-session.js";
import { BACKGROUND_TASK_CHANNEL_KIND, backgroundTaskEventIdOf, isBackgroundTaskSession } from "./background-tasks/background-task-session.js";
import { conversationWakeupRunId } from "./conversation-wakeups/conversation-wakeup-turn.js";
import { isRestrictedChildTurn } from "./restricted-child-turn.js";

export type TurnPresence = "delegated" | "live" | "scenario";

export function turnPresence(session: Pick<SessionContext["session"], "auth" | "parent" | "turn">): TurnPresence {
  if (isRestrictedChildTurn(session)) return "delegated";
  const kind = session.turn.kind;
  return kind === "scheduled" || kind === "wakeup" || scenarioMarked(session.auth) ? "scenario" : "live";
}

function scenarioMarked(auth: SessionAuth): boolean {
  const carrier = { session: { auth } };
  return scheduledRunId(carrier) !== null || conversationWakeupRunId(auth) !== null || backgroundTaskEventIdOf(carrier) !== null;
}

export function resolvePresence(ctx: Pick<DynamicResolveContext, "channel" | "session">): TurnPresence {
  const kind = ctx.channel.kind;
  if (kind === "subagent" || kind === BACKGROUND_TASK_CHANNEL_KIND || isBackgroundTaskSession(ctx)) return "delegated";
  return scenarioMarked(ctx.session.auth) ? "scenario" : "live";
}
