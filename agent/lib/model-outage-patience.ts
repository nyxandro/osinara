/**
 * How long a turn waits for a model that does not answer.
 *
 * Export:
 * - `modelOutagePatience`: two minutes for a turn someone waits behind; a run by schedule waits until an hour after
 *   its scheduled time.
 *
 * Key constructs:
 * - A run by schedule has its own session and queue: nobody waits behind it, while a run that gave up after two
 *   minutes was simply lost until its next occurrence. The hour counts from the scheduled time, not from each failed
 *   call: a delegated child acts under the same auth, so it, its parent and a restarted run share one end.
 * - Only the turn's own auth counts. A button pressed inside a scenario goes on under the person who pressed it, and
 *   they wait. A wake-up runs in the queue of its chat, where an hour would hold every message behind it.
 * - An update of the application waits for running turns only for minutes, so it ends the long wait and the run fails.
 * - The sandbox stops after half an hour without commands: a run that waited longer keeps its workspace, not `/tmp`.
 */
import type { SessionAuth } from "../runtime/context.js";
import type { ModelOutagePatience } from "../runtime/turn/model-outage.js";
import { AppError } from "./app-error.js";
import { isRuntimeUpdateWaiting } from "./runtime-maintenance.js";

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const ATTENDED_WAIT_MS = 2 * MINUTE_MS;
const SCENARIO_WAIT_MS = 60 * MINUTE_MS;
const ATTENDED: ModelOutagePatience = {
  outlastsBrokenAnswers: false,
  pausesMs: [10 * SECOND_MS, 20 * SECOND_MS, 40 * SECOND_MS],
  until: (startedAt) => startedAt + ATTENDED_WAIT_MS,
};
const SCENARIO_PAUSES_MS = [10 * SECOND_MS, 20 * SECOND_MS, 40 * SECOND_MS, MINUTE_MS, 2 * MINUTE_MS, 5 * MINUTE_MS] as const;

function scenarioOf(auth: SessionAuth): { readonly runId: string; readonly scheduledAt: number } | null {
  const attributes = auth.current?.attributes;
  const runId = attributes?.scheduledRunId;
  if (typeof runId !== "string" || runId === "") return null;
  const scheduledAt = Date.parse(String(attributes?.scheduleScheduledFor));
  if (Number.isNaN(scheduledAt)) throw new AppError("AGENT_SCHEDULE_TIME_INVALID", "Для расписания нужны корректные дата и часовой пояс");
  return { runId, scheduledAt };
}

export function modelOutagePatience({ session }: {
  readonly session: { readonly auth: SessionAuth; readonly turn: { readonly id: string } };
}): ModelOutagePatience {
  const scenario = scenarioOf(session.auth);
  if (scenario === null) return ATTENDED;
  const { runId, scheduledAt } = scenario;
  const log = (outcome: "ended_by_update" | "recovered" | "started", waitedMs?: number): void => {
    console.info(JSON.stringify({ code: "AGENT_SCHEDULE_MODEL_WAIT", outcome, runId, turnId: session.turn.id, waitedMs }));
  };
  return {
    mayWait: async () => {
      if (!await isRuntimeUpdateWaiting()) return true;
      log("ended_by_update");
      return false;
    },
    outlastsBrokenAnswers: true,
    pausesMs: SCENARIO_PAUSES_MS,
    report: (event) => log(event.kind, event.kind === "recovered" ? event.waitedMs : undefined),
    // A run late already, after a downtime say, still waits as long as a chat does.
    until: (startedAt) => Math.max(startedAt + ATTENDED_WAIT_MS, scheduledAt + SCENARIO_WAIT_MS),
  };
}
