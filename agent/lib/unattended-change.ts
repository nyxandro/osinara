/**
 * Lasting changes that only a person's own turn may make (#637).
 *
 * Exports:
 * - `requirePersonTurn`: refuses a change of memory, skills, groups or other schedules in a turn no person started.
 * - `requireScheduleChangeAllowed`: the same for `manage_agent_schedule`, where a run by schedule may still pause
 *   itself and a wake-up keeps its own narrower rules (`agent-schedule-wakeup-update.ts`).
 *
 * Key constructs:
 * - A run by schedule, a wake-up and a delegated task read mail and pages somebody else wrote. A change that outlives
 *   the run (a rewritten schedule, a deleted record, a skill given to a group) would let such text keep acting after
 *   the run is over, with nobody there to see it.
 * - The turn itself is checked when the tool runs, by `turnPresence`. The tool set is not reshaped: a wake-up keeps the
 *   conversation's tool descriptions byte-identical, so the provider keeps reusing its cache.
 */
import type { SessionContext } from "../runtime/context.js";

import { AppError } from "./app-error.js";
import { IDLE_REVIEW_FIELDS } from "./schedule-checks/idle-review-update.js";
import { turnPresence } from "./turn-presence.js";

type TurnSession = Pick<SessionContext["session"], "auth" | "parent" | "turn">;

export function requirePersonTurn(session: TurnSession, refusal: { readonly code: string; readonly message: string }): void {
  if (turnPresence(session) === "live") return;
  throw new AppError(refusal.code, refusal.message, { isExpectedRefusal: true });
}

/** The schedule an isolated run belongs to; the marks survive in the initiator when a button continues the run. */
function ownScheduleId(session: TurnSession, contexts = [session.auth.current, session.auth.initiator]): string | null {
  for (const context of contexts) {
    const { scheduledRunId, scheduleId } = context?.attributes ?? {};
    if (typeof scheduledRunId === "string" && scheduledRunId && typeof scheduleId === "string" && scheduleId) return scheduleId;
  }
  return null;
}

export function requireScheduleChangeAllowed(
  session: TurnSession,
  change: { readonly action: string; readonly fields?: readonly string[]; readonly id?: string },
): void {
  const presence = turnPresence(session);
  if (presence === "live" || presence === "wakeup") return;
  if (presence === "scenario" && change.id !== undefined) {
    if (change.action === "pause" && change.id === ownScheduleId(session)) return;
    // Whether the run was asked about a long silence, and whether the change makes it rarer, the repository decides by the run
    // itself (#638): only that very run may try, not a turn a button continued, and never with a new task.
    if (change.action === "update" && change.fields?.every((field) => IDLE_REVIEW_FIELDS.has(field)) === true &&
      change.id === ownScheduleId(session, [session.auth.current])) return;
  }
  throw new AppError(
    "AGENT_SCHEDULE_CHANGE_NEEDS_PERSON",
    "Запуск без человека может только поставить на паузу собственный сценарий (action pause, id из scheduled_agent_run). " +
      "Создать, изменить или удалить расписание человек просит в чате: сообщите в итоге, что нужно поменять",
    { isExpectedRefusal: true },
  );
}
