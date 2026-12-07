/**
 * Completion of a scheduled run whose answer was kept for a resend (#589).
 *
 * Export:
 * - `completeOfferedAgentScheduleRun`: closes the run as done and keeps the recurrence.
 *
 * The answer's Telegram send broke in the network, so it may or may not have arrived; its chat was
 * offered to have it sent again with one press. The run did its work: it counts toward the limit,
 * a one-time scenario closes, and the owner gets no failure notice.
 */
import { database } from "../database.js";
import { finishActiveAgentScheduleRun } from "./agent-schedule-run-completion.js";

export async function completeOfferedAgentScheduleRun(
  applicationSessionId: string,
  agentSessionId: string,
  completedAt: Date,
): Promise<boolean> {
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    const completed = await finishActiveAgentScheduleRun(client, {
      applicationSessionId,
      completedAt,
      agentSessionId,
      outcome: { kind: "offered" },
    });
    await client.query("COMMIT");
    return completed;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
