/**
 * Ends of a scheduled run that alert nobody.
 *
 * Exports:
 * - `completeSilentAgentScheduleRun`: the model deliberately finished without a message; the run is
 *   successful and the recurrence goes on.
 * - `withdrawAgentScheduleRun`: the run was cut because its person or chat lost access (#642).
 *
 * A scenario may say to skip an empty report. Such a run is done, not a delivery that went
 * missing: it raises no failure notice, plans the next occurrence and leaves the result counter
 * untouched. The shared completion step still treats silence as unconfirmed delivery whenever a
 * message may already have reached Telegram in the same run.
 */
import { database } from "../database.js";
import { finishActiveAgentScheduleRun } from "./agent-schedule-run-completion.js";

async function endRun(
  kind: "silent" | "withdrawn", applicationSessionId: string, agentSessionId: string, completedAt: Date,
): Promise<boolean> {
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    const ended = await finishActiveAgentScheduleRun(client, { applicationSessionId, completedAt, agentSessionId, outcome: { kind } });
    await client.query("COMMIT");
    return ended;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function completeSilentAgentScheduleRun(applicationSessionId: string, agentSessionId: string, completedAt: Date): Promise<boolean> {
  return await endRun("silent", applicationSessionId, agentSessionId, completedAt);
}

export async function withdrawAgentScheduleRun(applicationSessionId: string, agentSessionId: string, completedAt: Date): Promise<boolean> {
  return await endRun("withdrawn", applicationSessionId, agentSessionId, completedAt);
}
