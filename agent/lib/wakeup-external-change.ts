/**
 * A log line for every change a wake-up in the conversation makes in a connected service (#618).
 *
 * Export:
 * - `noteWakeupExternalChange`: logs `AGENT_WAKEUP_EXTERNAL_CHANGE` when the turn is a wake-up; any other turn logs
 *   nothing. It takes the running turn's session, or a connector's caller already built from it.
 *
 * A wake-up acts without the person there to see it, so this line answers "what did the agent do without me". It
 * names the connector, the action and the wake-up's schedule, never the arguments or the content.
 */
import type { SessionContext } from "../runtime/context.js";

import type { ConnectorCaller } from "./connector-caller.js";
import { CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE } from "./conversation-wakeups/conversation-wakeup-turn.js";
import { turnPresence } from "./turn-presence.js";

type TurnSession = Pick<SessionContext["session"], "auth" | "parent" | "turn">;

function wakeupOf(source: ConnectorCaller | TurnSession): { scheduleId: string | null } | null {
  if ("presence" in source) {
    return source.presence === "wakeup" ? { scheduleId: source.scenario?.scheduleId ?? null } : null;
  }
  if (turnPresence(source) !== "wakeup") return null;
  const scheduleId = source.auth.current?.attributes[CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE];
  return { scheduleId: typeof scheduleId === "string" ? scheduleId : null };
}

export function noteWakeupExternalChange(
  source: ConnectorCaller | TurnSession,
  change: { readonly action: string; readonly connector: string },
): void {
  const wakeup = wakeupOf(source);
  if (wakeup === null) return;
  console.info(JSON.stringify({
    action: change.action,
    code: "AGENT_WAKEUP_EXTERNAL_CHANGE",
    connector: change.connector,
    scheduleId: wakeup.scheduleId,
  }));
}
