/**
 * Run lifecycle of a wake-up turn inside its chat's own conversation.
 *
 * Export:
 * - `conversationWakeupRunRepository`: binds the turn to its run and closes the run when that
 *   turn completes, fails, or is cancelled.
 *
 * The run is closed by the same completion logic as every scheduled run: it counts the execution,
 * applies the run limit, and schedules the next occurrence. A turn that delivered a message counts
 * as delivered, a turn that stayed silent as silent, and silence after a delivery that may have
 * started is a failure, because the two cannot be told apart. Only the run's own admitted turn
 * closes it; a turn refused before admission never reached the model, so its wake-up is parked.
 */
import { AppError } from "../app-error.js";
import { database } from "../database.js";
import { finishActiveAgentScheduleRun } from "../agent-schedules/agent-schedule-run-completion.js";
import type { WakeupTurnEnd } from "./conversation-wakeup-events.js";
import { inTransaction, WAKEUP_NOT_STARTED_CODE, withdrawUnstartedRun } from "./conversation-wakeup-transitions.js";

interface WakeupTurn {
  applicationSessionId: string;
  agentSessionId: string;
  agentTurnId: string;
  runId: string;
}

export const conversationWakeupRunRepository = {
  async admitTurn(turn: WakeupTurn): Promise<void> {
    const result = await database().query(
      `UPDATE agent_schedule_runs SET agent_turn_id = $4, updated_at = now()
        WHERE id = $1 AND application_session_id = $2 AND agent_session_id = $3 AND status = 'running'
          AND recovery_protocol = 2 AND (agent_turn_id IS NULL OR agent_turn_id = $4)`,
      [turn.runId, turn.applicationSessionId, turn.agentSessionId, turn.agentTurnId],
    );
    if (result.rowCount !== 1) {
      throw new AppError("AGENT_SCHEDULE_ATTEMPT_STALE", "Попытка запуска расписания уже закрыта");
    }
  },

  /** A tool of the wake-up's turn has just sent the person something: the run counts as one that reached them (#638). */
  async markReachedPerson(runId: string): Promise<void> {
    await database().query("UPDATE agent_schedule_runs SET reached_person = true, updated_at = now() WHERE id = $1", [runId]);
  },

  /** Returns false when the run was already closed, which a replayed terminal event may observe. */
  async finishTurn(turn: WakeupTurn & { completedAt: Date; end: WakeupTurnEnd }): Promise<boolean> {
    return await inTransaction(async (client) => {
      const run = await client.query<{ agent_turn_id: string | null; schedule_id: string }>(
        `SELECT agent_turn_id, schedule_id::text FROM agent_schedule_runs
          WHERE id = $1 AND application_session_id = $2 AND agent_session_id = $3 AND recovery_protocol = 2
            AND status = 'running'
          FOR UPDATE`,
        [turn.runId, turn.applicationSessionId, turn.agentSessionId],
      );
      const row = run.rows[0];
      if (!row) return false;
      if (row.agent_turn_id === null) {
        return await withdrawUnstartedRun(client, row.schedule_id, turn.runId, turn.end.kind === "withdrawn" ? null : WAKEUP_NOT_STARTED_CODE);
      }
      if (row.agent_turn_id !== turn.agentTurnId) return false;
      // An answer whose send broke in the network was kept for a resend its chat can ask for (#589).
      const delivery = await client.query<{ delivered: boolean; offered: boolean }>(
        `SELECT coalesce(bool_or(delivery.status = 'delivered'), false) AS delivered,
                coalesce(bool_or(offer.id IS NOT NULL), false) AS offered
           FROM telegram_final_deliveries delivery
           LEFT JOIN telegram_answer_resend_offers offer ON offer.delivery_id = delivery.id
          WHERE delivery.application_session_id = $1 AND delivery.agent_session_id = $2 AND delivery.agent_turn_id = $3`,
        [turn.applicationSessionId, turn.agentSessionId, turn.agentTurnId],
      );
      const { delivered, offered } = delivery.rows[0]!;
      return await finishActiveAgentScheduleRun(client, {
        applicationSessionId: turn.applicationSessionId,
        completedAt: turn.completedAt,
        agentSessionId: turn.agentSessionId,
        outcome: turn.end.kind === "failed"
          ? { errorCode: turn.end.code, kind: "failed" }
          : turn.end.kind === "withdrawn" ? { kind: "withdrawn" }
          : delivered || turn.end.askedPerson ? { kind: "delivered" } : offered ? { kind: "offered" } : { kind: "silent" },
        runId: turn.runId,
      });
    });
  },
};
