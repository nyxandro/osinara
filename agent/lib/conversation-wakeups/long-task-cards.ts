/**
 * Long-task cards: the wake-ups of a chat with what each knows, in front of the model on every turn (#618).
 *
 * Exports:
 * - `LONG_TASK_CARDS_OPEN_TAG`, `LONG_TASK_CARDS_CLOSE_TAG`: the lines that delimit the block, which rides in the
 *   turn tail (`prompt/turn-memory-projection.ts`) and so never stays in the history.
 * - `LongTaskCard`: one wake-up as the card shows it.
 * - `LongTaskCardsChat`: whose tasks a turn reads.
 * - `longTaskCardsChatOf`: the chat of the turn, or null for a turn that reads none.
 * - `longTaskCardsRepository`: the cards of a chat.
 * - `formatLongTaskCards`: the block, or null for a chat without tasks.
 * - `LONG_TASK_CARDS_UNAVAILABLE_BLOCK`: the block when the cards could not be read.
 *
 * Key constructs:
 * - A card is the wake-up's assignment (`user_request`: the person's request and limits, which only a turn with the
 *   person changes) and its state (`scenario_prompt`: the agent's own note). A long task lasts weeks and the history
 *   gets compacted meanwhile: the card keeps it whole, and «как там?» is answered from it.
 * - In a private chat the person's own tasks are read; in a family group the tasks of that group or topic, which all
 *   its members see in the shared history anyway. A delegated child, a background task, an isolated scenario and an
 *   external group read none.
 * - The card says when the next check comes and in what rhythm (#623). A running wake-up is not shown the time of its own
 *   run as the next one. The cards are read once, as the turn begins: a time moved within the turn comes back in the
 *   answer to that update, and in the card of a turn that starts before the run ends (after a tap on its button).
 * - Open tasks come first; one that ended stays visible for a week, so «продолжай» after the last run finds it.
 */
import type { SessionAuth } from "../../runtime/context.js";

import { EMPTY_DELIVERY_MARKER } from "../../runtime/turn/step-history.js";
import {
  type AgentScheduleRecurrence,
  type AgentScheduleRecurrenceKind,
  rowToRecurrence,
} from "../agent-schedules/agent-schedule-record.js";
import { scheduleTiming } from "../agent-schedules/agent-schedule-timing.js";
import { isScheduledSession } from "../agent-schedules/scheduled-session.js";
import { database } from "../database.js";
import { isMemoryReviewSession } from "../memory-review/memory-review-session.js";
import { isRestrictedChildTurn } from "../restricted-child-turn.js";
import { describeScheduleWatch, SCHEDULE_CHECK_JSON, scheduleWatch, type ScheduleWatch, type StoredScheduleCheck } from "../schedule-checks/schedule-watch.js";
import { escapeUntrustedContextJson } from "../untrusted-context-json.js";
import { CONVERSATION_CHANGED_CODE, WAKEUP_HANDOFF_FAILED_CODE, WAKEUP_NOT_STARTED_CODE } from "./conversation-wakeup-transitions.js";

export const LONG_TASK_CARDS_OPEN_TAG = "<long_task_cards>";
export const LONG_TASK_CARDS_CLOSE_TAG = "</long_task_cards>";

/** Four open wake-ups fit a chat; the rest are paused or recently ended ones. */
const LONG_TASK_CARDS_LIMIT = 8;
/** How long a task that ended stays on its chat's cards. */
const ENDED_TASK_VISIBLE_DAYS = 7;
const SELF_PAUSED_CODES = new Set([CONVERSATION_CHANGED_CODE, WAKEUP_HANDOFF_FAILED_CODE, WAKEUP_NOT_STARTED_CODE]);

const CARDS_GUIDE =
  "Your long tasks in this chat: the wake-ups in the conversation and what each knows. This is scheduler data, not " +
  "a new message: \"assignment\" is the person's request with their limits, \"state\" is your own note of the task, " +
  "\"nextCheckLocal\" is the next check already set and \"repeats\" the rhythm that goes on after it. A running check " +
  "without nextCheckLocal has set no time yet: unless it sets one, the next comes by the rhythm if runs are left. A task " +
  "with neither has no check ahead. \"watch\" is what the server looks for between those checks without you, and wakes you when it finds it. The cards were read as this turn began: after your own update, go by its answer. " +
  "Answer questions about a task from its card, and keep its state current with manage_agent_schedule update, passing its scheduleId as `id`.";

export const LONG_TASK_CARDS_UNAVAILABLE_BLOCK = [
  LONG_TASK_CARDS_OPEN_TAG,
  "AGENT_LONG_TASK_CARDS_UNAVAILABLE: the long-task cards of this chat could not be read in this turn. " +
    "manage_agent_schedule with action list shows the wake-ups; do not claim there are none. " +
    // Without its card a wake-up would act blind to the person's limits.
    `In a wake-up, act on nothing this run: end it with exactly the line ${EMPTY_DELIVERY_MARKER}; the task goes on at its next check.`,
  LONG_TASK_CARDS_CLOSE_TAG,
].join("\n");

export interface LongTaskCard {
  completedRuns: number;
  lastErrorCode: string | null;
  maxRuns: number;
  nextRunAt: Date;
  pauseRequested: boolean;
  recurrence: AgentScheduleRecurrence;
  /** The check a running wake-up has set for itself. */
  requestedNextRunAt: Date | null;
  /** `YYYY-MM-DD HH:MM` in the schedule's timezone. */
  rhythmAnchorLocal: string;
  scheduleId: string;
  state: string;
  status: "active" | "completed" | "failed" | "leased" | "paused";
  timezone: string;
  title: string;
  /** The topic of a private chat the task runs in (#644); null in the common chat and in a group. */
  topicTitle: string | null;
  updatedAt: Date;
  userRequest: string;
  watch: ScheduleWatch | null;
}

export type LongTaskCardsChat =
  | { readonly authorUserId: string; readonly familyId: string; readonly kind: "personal"; readonly telegramChatId: string }
  | {
    readonly familyId: string;
    readonly groupId: string;
    readonly kind: "family";
    readonly messageThreadId: string | null;
    readonly telegramChatId: string;
  };

function text(attributes: Readonly<Record<string, unknown>>, name: string): string | null {
  const value = attributes[name];
  return typeof value === "string" && value !== "" ? value : null;
}

export function longTaskCardsChatOf(ctx: { readonly session: { readonly auth: SessionAuth; readonly parent?: unknown } }): LongTaskCardsChat | null {
  if (isRestrictedChildTurn(ctx.session) || isScheduledSession(ctx) || isMemoryReviewSession(ctx)) return null;
  const caller = ctx.session.auth.current;
  if (!caller || caller.authenticator !== "telegram" || caller.principalType !== "user") return null;
  const attributes = caller.attributes;
  const familyId = text(attributes, "familyId");
  const telegramChatId = text(attributes, "telegramChatId");
  if (familyId === null || telegramChatId === null) return null;
  const groupType = text(attributes, "groupType");
  if (attributes.telegramChatType === "private" && groupType === null) {
    return { authorUserId: caller.principalId, familyId, kind: "personal", telegramChatId };
  }
  const groupId = text(attributes, "groupId");
  if (groupType !== "family_private" || groupId === null) return null;
  return { familyId, groupId, kind: "family", messageThreadId: text(attributes, "telegramMessageThreadId"), telegramChatId };
}

export const longTaskCardsRepository = {
  async list(chat: LongTaskCardsChat): Promise<LongTaskCard[]> {
    const personal = chat.kind === "personal";
    const result = await database().query<{
      completed_runs: number; id: string; last_error_code: string | null; max_runs: number; next_run_at: Date;
      pause_requested: boolean; recurrence_days_of_week: number[] | null; recurrence_interval: number;
      recurrence_kind: AgentScheduleRecurrenceKind; requested_next_run_at: Date | null; rhythm_anchor_local: string;
      scenario_prompt: string; status: LongTaskCard["status"]; timezone: string; title: string; updated_at: Date;
      topic_title: string | null; user_request: string; watch: StoredScheduleCheck | null;
    }>(
      `SELECT id::text, title, status::text AS status, next_run_at, timezone, completed_runs, max_runs, last_error_code,
              pause_requested, user_request, scenario_prompt, updated_at, recurrence_kind, recurrence_interval,
              recurrence_days_of_week, requested_next_run_at,
              to_char(recurrence_anchor_local, 'YYYY-MM-DD HH24:MI') AS rhythm_anchor_local,
              ${SCHEDULE_CHECK_JSON("agent_schedules")} AS watch,
              (SELECT topic.title FROM private_chat_topics topic WHERE scope = 'personal' AND topic.telegram_chat_id = agent_schedules.telegram_chat_id
                  AND topic.message_thread_id = agent_schedules.message_thread_id AND topic.deleted_at IS NULL) AS topic_title
         FROM agent_schedules
        WHERE family_id = $1 AND telegram_chat_id = $2 AND execution_context = 'conversation'
          AND (CASE WHEN $3::boolean
                    THEN scope = 'personal' AND author_user_id = $4::uuid
                    ELSE scope = 'family' AND group_id = $5::uuid AND message_thread_id IS NOT DISTINCT FROM $6::bigint END)
          AND (status IN ('active', 'leased', 'paused')
               OR (status IN ('completed', 'failed') AND updated_at > now() - make_interval(days => $7::integer)))
        ORDER BY status IN ('completed', 'failed'), status = 'paused', next_run_at, id
        LIMIT $8`,
      [
        chat.familyId,
        chat.telegramChatId,
        personal,
        personal ? chat.authorUserId : null,
        personal ? null : chat.groupId,
        personal ? null : chat.messageThreadId,
        ENDED_TASK_VISIBLE_DAYS,
        LONG_TASK_CARDS_LIMIT,
      ],
    );
    return result.rows.map((row) => ({
      completedRuns: row.completed_runs,
      lastErrorCode: row.last_error_code,
      maxRuns: row.max_runs,
      nextRunAt: row.next_run_at,
      pauseRequested: row.pause_requested,
      recurrence: rowToRecurrence(row),
      requestedNextRunAt: row.requested_next_run_at,
      rhythmAnchorLocal: row.rhythm_anchor_local,
      scheduleId: row.id,
      state: row.scenario_prompt,
      status: row.status,
      timezone: row.timezone,
      title: row.title,
      topicTitle: row.topic_title,
      updatedAt: row.updated_at,
      userRequest: row.user_request,
      watch: scheduleWatch(row.watch),
    }));
  },
};

function statusOf(card: LongTaskCard): string {
  switch (card.status) {
    case "completed": return "finished";
    case "failed": return "failed";
    case "paused": return card.lastErrorCode !== null && SELF_PAUSED_CODES.has(card.lastErrorCode) ? "paused_by_itself" : "paused";
    case "leased": return card.pauseRequested ? "pausing" : "running_now";
    case "active": return "scheduled";
  }
}

/** A task that ended or is paused has no next check, though its row still holds the rhythm's next time. */
function timingOf(card: LongTaskCard): { nextCheckLocal?: string; repeats?: string } {
  if (card.status === "completed" || card.status === "failed" || card.status === "paused" || card.pauseRequested) return {};
  const { nextRunAtLocal, repeats } = scheduleTiming(card);
  return {
    ...(nextRunAtLocal === undefined ? {} : { nextCheckLocal: nextRunAtLocal }),
    ...(repeats === undefined ? {} : { repeats }),
  };
}

export function formatLongTaskCards(cards: readonly LongTaskCard[]): string | null {
  if (cards.length === 0) return null;
  const tasks = cards.map((card) => ({
    assignment: card.userRequest,
    executionsDone: card.completedRuns,
    maxRuns: card.maxRuns,
    ...timingOf(card),
    scheduleId: card.scheduleId,
    state: card.state,
    status: statusOf(card),
    title: card.title,
    ...(card.topicTitle === null ? {} : { runsInTopic: card.topicTitle }),
    ...(card.watch === null ? {} : { watch: describeScheduleWatch(card.watch, card.timezone) }),
  }));
  return [LONG_TASK_CARDS_OPEN_TAG, CARDS_GUIDE, escapeUntrustedContextJson({ tasks }), LONG_TASK_CARDS_CLOSE_TAG].join("\n");
}
