/**
 * What the person asked for in the matter a wake-up carries (#637).
 *
 * Export:
 * - `wakeupAssignment`: the title and the person's assignment of the wake-up's own schedule; null outside a wake-up.
 *
 * The assignment is written only in a turn with the person (`agent-schedule-wakeup-update.ts`), so an address in it is
 * one the person knows of.
 */
import type { SessionContext } from "../runtime/context.js";

import { CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE } from "./conversation-wakeups/conversation-wakeup-turn.js";
import { database } from "./database.js";
import { turnPresence } from "./turn-presence.js";

export interface WakeupAssignment {
  readonly scheduleId: string;
  readonly title: string;
  readonly userRequest: string;
}

export async function wakeupAssignment(
  session: Pick<SessionContext["session"], "auth" | "parent" | "turn">,
): Promise<WakeupAssignment | null> {
  if (turnPresence(session) !== "wakeup") return null;
  const scheduleId = session.auth.current?.attributes[CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE];
  if (typeof scheduleId !== "string") throw new Error("AGENT_WAKEUP_SCHEDULE_MISSING: a wake-up turn names no schedule");
  const row = (await database().query<{ title: string; user_request: string }>(
    "SELECT title, user_request FROM agent_schedules WHERE id = $1",
    [scheduleId],
  )).rows[0];
  if (row === undefined) throw new Error(`AGENT_WAKEUP_SCHEDULE_MISSING: schedule ${scheduleId} of the wake-up is gone`);
  return { scheduleId, title: row.title, userRequest: row.user_request };
}
