/**
 * The first look of a schedule's check, before it is saved (#638).
 *
 * Exports:
 * - `tryScheduleCheck`: whether this turn may set the check, one look, and what the model reads of it.
 * - `ScheduleCheckChange`: the schedule being created or changed, as far as the look depends on it.
 *
 * Key constructs:
 * - The change is checked first and in the schedule's own terms: a look reads a mailbox or runs a script, so nothing refused
 *   later may have looked before.
 * - A script that breaks at once is refused. What is there already — a printed line, matching letters — is saved as seen and
 *   shown to the model now: it alone knows whether that is the event itself or the value to compare with. A mistyped search
 *   answers with an empty list and no error, so the number of matches and the latest letters are its only sign.
 * - A repeated call returns what it already saved; another look could only mislead.
 */
import type { SandboxSession } from "../../runtime/sandbox/types.js";
import type { AgentScheduleAuthorization } from "../agent-schedules/agent-schedule-context.js";
import { requireCheckChangedInScheduleChat } from "../agent-schedules/agent-schedule-conversation.js";
import { type AgentScheduleRecurrence, rowToRecurrence } from "../agent-schedules/agent-schedule-record.js";
import {
  requireAgentScheduleDestination, requireAgentScheduleMutationAccess, selectAgentSchedule,
} from "../agent-schedules/agent-schedule-repository-helpers.js";
import { requireNoScheduleCreatedFromWakeup } from "../agent-schedules/agent-schedule-wakeup-update.js";
import { AppError } from "../app-error.js";
import { chatTimezoneOf } from "../chat-clock/chat-timezone.js";
import { database } from "../database.js";
import { withForeignTextNote } from "../foreign-text.js";
import { escapeUntrustedContextJson } from "../untrusted-context-json.js";
import { type FirstLookedCheck, LETTERS_BY_SENDERS, lettersOnClock, type ScheduleCheckSpec } from "./schedule-check-contract.js";
import { requireOwnDay } from "./schedule-check-input.js";
import { startMailCheck } from "./schedule-check-mail.js";
import { checkMayUse, SCRIPT_CHECK_TOOL } from "./schedule-check-rights.js";
import { runCheckScript, SCRIPT_TOOL_OFF_CODE } from "./schedule-check-script.js";

export type ScheduleCheckChange = { readonly check: ScheduleCheckSpec } & (
  | { readonly action: "create"; readonly firstRunAt: Date; readonly recurrence: AgentScheduleRecurrence; readonly scope: "family" | "personal" }
  | { readonly action: "update"; readonly id: string; readonly nextRunAt?: Date | undefined; readonly recurrence?: AgentScheduleRecurrence | undefined }
);

interface Trial {
  readonly getSandbox: () => Promise<Pick<SandboxSession, "run">>;
  readonly operationKey: string;
}

interface CheckOwner {
  /** Only the pace changes: the check goes on from its last look (`schedule-check-store.ts`). */
  readonly repaced: boolean;
  readonly scope: "family" | "personal";
  readonly userId: string;
}

async function isApplied(auth: AgentScheduleAuthorization, operationKey: string): Promise<boolean> {
  const applied = await database().query(
    "SELECT 1 FROM agent_schedule_operations WHERE family_id = $1 AND operation_key = $2",
    [auth.familyId, operationKey],
  );
  return applied.rowCount === 1;
}

/** Whose check it will be, once nothing in the change itself stands against it. */
async function requireCheckAllowed(auth: AgentScheduleAuthorization, change: ScheduleCheckChange, now: Date): Promise<CheckOwner> {
  if (change.action === "create") {
    requireNoScheduleCreatedFromWakeup(auth.wakeupScheduleId);
    requireAgentScheduleDestination(auth, change.scope);
    requireOwnDay(change.recurrence, change.firstRunAt, now);
    return { repaced: false, scope: change.scope, userId: auth.userId };
  }
  const client = await database().connect();
  try {
    const schedule = await selectAgentSchedule(client, auth.familyId, change.id);
    if (schedule === null) throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Агентное расписание не найдено");
    await requireAgentScheduleMutationAccess(client, auth, schedule);
    requireCheckChangedInScheduleChat(auth, schedule);
    // Its chat is this one, and an external group has no turn that could ask.
    if (schedule.scope === "group") throw new AppError("AGENT_SCHEDULE_CHECK_SCOPE_INVALID", "У автоматизации внешней группы проверок сервера не бывает");
    if (schedule.status === "leased" && change.id !== (auth.wakeupScheduleId ?? auth.scheduledRun?.scheduleId)) {
      throw new AppError("AGENT_SCHEDULE_RUN_IN_PROGRESS", "Запланированный сценарий сейчас выполняется. Повторите изменение после завершения");
    }
    requireOwnDay(change.recurrence ?? rowToRecurrence(schedule), change.nextRunAt ?? schedule.next_run_at, now);
    const repaced = schedule.watch !== null && schedule.watch.kind === change.check.kind && schedule.watch.condition === change.check.condition;
    return { repaced, scope: schedule.scope, userId: schedule.author_user_id };
  } finally {
    client.release();
  }
}

export interface TriedScheduleCheck {
  readonly check: FirstLookedCheck;
  /** Joined to the tool's answer; empty for a repeated call. */
  readonly report: { readonly firstLook?: Record<string, unknown> };
}

const ALREADY_SEEN = "This is there now and is saved as seen: only something new starts a run.";

const PACE_ONLY = "Only the pace changed: the server goes on from its last look, and whatever came since then still starts a run. Do not report it now.";

async function tryScript(auth: AgentScheduleAuthorization, spec: ScheduleCheckSpec, owner: CheckOwner, at: Date, trial: Trial): Promise<TriedScheduleCheck> {
  if (!await checkMayUse(auth.familyId, SCRIPT_CHECK_TOOL)) {
    throw new AppError(SCRIPT_TOOL_OFF_CODE, "Владелец выключил здесь Bash, поэтому следить скриптом нельзя. Скажите об этом человеку", { isExpectedRefusal: true });
  }
  const look = await runCheckScript(await trial.getSandbox(), spec.condition, null);
  switch (look.kind) {
    case "quiet": return { check: { firstLook: { at, position: null }, spec }, report: { firstLook: { printed: null } } };
    case "found": return {
      check: { firstLook: { at, position: look.position }, spec },
      report: {
        firstLook: {
          note: owner.repaced ? PACE_ONLY : `${ALREADY_SEEN} If it is the awaited event itself, tell the person now and pause this schedule.`,
          printed: look.output,
        },
      },
    };
    case "broken": throw new AppError(
      look.errorCode,
      `Скрипт не прошёл пробный запуск: ${escapeUntrustedContextJson(look.detail)}. Проверка не сохранена: исправьте check.script и повторите`,
    );
    default: throw new AppError(look.errorCode, "Скрипт проверить не удалось: рабочее окружение не отвечает. Проверка не сохранена, повторите позже");
  }
}

async function tryMail(auth: AgentScheduleAuthorization, spec: ScheduleCheckSpec, owner: CheckOwner, at: Date): Promise<TriedScheduleCheck> {
  const started = await startMailCheck({ familyId: auth.familyId, scope: owner.scope, userId: owner.userId }, spec.condition);
  const timezone = await chatTimezoneOf({ familyId: auth.familyId, groupType: auth.groupType, userId: auth.userId }) ?? "UTC";
  return {
    check: { firstLook: { at, position: started.position }, spec },
    report: {
      firstLook: withForeignTextNote(LETTERS_BY_SENDERS, {
        latestLetters: started.latest.map((letter) => lettersOnClock(letter, timezone)),
        matchesLastWeek: started.matchesLastWeek,
        note: owner.repaced ? PACE_ONLY : started.latest.length > 0 ? ALREADY_SEEN : started.onlyOwnLetters ? ONLY_OWN_LETTERS : NEVER_MATCHED,
      }),
    },
  };
}

const NEVER_MATCHED =
  "This search has never matched a letter. That is right for a sender who has not written yet; otherwise find such a letter with the mail tool and correct the search now, for a wrong one stays silent forever.";
const ONLY_OWN_LETTERS =
  "So far this search matches only letters the person sent themselves; a letter that comes will be reported. That is right while the first answer is awaited.";

export async function tryScheduleCheck(auth: AgentScheduleAuthorization, change: ScheduleCheckChange, trial: Trial): Promise<TriedScheduleCheck> {
  const at = new Date();
  if (await isApplied(auth, trial.operationKey)) return { check: { firstLook: { at, position: null }, spec: change.check }, report: {} };
  const owner = await requireCheckAllowed(auth, change, at);
  return change.check.kind === "script" ? await tryScript(auth, change.check, owner, at, trial) : await tryMail(auth, change.check, owner, at);
}
