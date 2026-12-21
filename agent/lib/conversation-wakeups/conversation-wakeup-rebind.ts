/**
 * The chat's wake-ups follow its conversation when a new one replaces it (#618).
 *
 * Export:
 * - `rebindConversationWakeups`: moves the wake-ups bound to a replaced conversation into its replacement, in the
 *   transaction that replaces it.
 *
 * A conversation is replaced by the person's «начать заново», after a failure, or by itself after a long pause.
 * Before #618 its wake-ups then paused at their next run and waited for the person: a long task stopped without
 * anyone knowing. The task's card carries what a wake-up needs, so it goes on in the new conversation. A wake-up the
 * person paused moves too, so resuming it later needs no other step.
 */
import type { PoolClient } from "pg";

export async function rebindConversationWakeups(client: PoolClient, replacedSessionId: string, replacementSessionId: string): Promise<void> {
  const moved = await client.query<{ id: string }>(
    `UPDATE agent_schedules SET conversation_session_id = $2, updated_at = now()
      WHERE conversation_session_id = $1 AND execution_context = 'conversation' AND status IN ('active', 'leased', 'paused')
      RETURNING id::text`,
    [replacedSessionId, replacementSessionId],
  );
  if (moved.rows.length === 0) return;
  // A run already queued but not yet handed to the runtime starts in the new conversation too: its turn is created
  // where the schedule points, and its admission checks the run's conversation.
  await client.query(
    `UPDATE agent_schedule_runs SET application_session_id = $2, updated_at = now()
      WHERE application_session_id = $1 AND status = 'dispatching' AND agent_turn_id IS NULL
        AND schedule_id = ANY($3::uuid[])`,
    [replacedSessionId, replacementSessionId, moved.rows.map((row) => row.id)],
  );
  for (const schedule of moved.rows) {
    console.info(JSON.stringify({
      code: "AGENT_CONVERSATION_WAKEUP_REBOUND", from: replacedSessionId, scheduleId: schedule.id, to: replacementSessionId,
    }));
  }
}
