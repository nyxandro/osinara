/**
 * The silence of a schedule as its row keeps it (#638).
 *
 * Exports:
 * - `SILENCE_COLUMNS`, `SilenceRow`: the columns, with the name a statement gives `agent_schedules`.
 * - `silenceOf`: the row as the idle review reads it.
 * - `IdleNoticeChange`, `saveSilence`: writes it back, with what the server has to say itself.
 * - `forgetSilence`: a person changed, resumed or started the schedule, so the count begins anew.
 */
import type { PoolClient } from "pg";

import { NO_SILENCE, type ScheduleSilence } from "./idle-review.js";

export interface SilenceRow {
  idle_review_at: Date | null;
  idle_review_runs: number;
  idle_reviews: number;
  silent_runs: number;
  silent_since: Date | null;
}

export const SILENCE_COLUMNS = (schedule: string): string =>
  ["silent_runs", "silent_since", "idle_reviews", "idle_review_at", "idle_review_runs"].map((column) => `${schedule}.${column}`).join(", ");

export function silenceOf(row: SilenceRow): ScheduleSilence {
  return {
    lastReviewAt: row.idle_review_at,
    reviews: row.idle_reviews,
    runsAtLastReview: row.idle_review_runs,
    silentRuns: row.silent_runs,
    silentSince: row.silent_since,
  };
}

/**
 * What the server is to write to the person itself: ask whether the schedule is needed, say that the agent turned it off, or
 * nothing. `keep` leaves what is waiting to be sent.
 */
export type IdleNoticeChange = "ask" | "keep" | "paused" | null;

export async function saveSilence(
  client: Pick<PoolClient, "query">, scheduleId: string, silence: ScheduleSilence, notice: IdleNoticeChange,
): Promise<void> {
  await client.query(
    `UPDATE agent_schedules
        SET silent_runs = $2, silent_since = $3, idle_reviews = $4, idle_review_at = $5, idle_review_runs = $6,
            idle_notice = CASE WHEN $7 = 'keep' THEN idle_notice ELSE $7 END
      WHERE id = $1`,
    [scheduleId, silence.silentRuns, silence.silentSince, silence.reviews, silence.lastReviewAt, silence.runsAtLastReview, notice],
  );
}

export async function forgetSilence(client: Pick<PoolClient, "query">, scheduleId: string): Promise<void> {
  await saveSilence(client, scheduleId, NO_SILENCE, null);
}
