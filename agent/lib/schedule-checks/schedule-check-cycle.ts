/**
 * The minute cycle of the checks the server makes for schedules, apart from the schedules' own dispatcher (#638).
 *
 * Exports:
 * - `ScheduleLook`: one look, whatever the check is made of.
 * - `createScheduleLook`: a look by kind — the script in the chat's sandbox, the search through the mail connector.
 * - `createScheduleCheckCycle`: takes due checks, looks side by side and starts a run on a find.
 * - `dispatchDueScheduleChecks`: the production cycle.
 *
 * Key constructs:
 * - A look may take minutes. In the dispatcher's own cycle it would hold every scenario of every family; here a slow look
 *   only delays other looks.
 * - A look that threw says nothing about the event: it is `unavailable`, never "nothing new".
 * - One check that fails to be saved or started leaves the others alone; its find is met again at its next look.
 */
import { Sema } from "async-sema";

import { AGENT_SCHEDULE_DISPATCH_BATCH_SIZE } from "../agent-schedules/agent-schedule-config.js";
import { type ScheduledChatStart, startClaimedAgentSchedule } from "../agent-schedules/agent-schedule-dispatcher.js";
import type { ClaimedAgentSchedule } from "../agent-schedules/claimed-agent-schedule.js";
import { errorCauseFields } from "../error-cause.js";
import type { ScheduleCheckResult } from "./schedule-check-contract.js";
import { decideScheduleCheck } from "./schedule-check-decision.js";
import { type MailCheckRunner, runMailCheck } from "./schedule-check-mail.js";
import { type DueScheduleCheck, scheduleCheckRepository } from "./schedule-check-repository.js";
import { type CheckRight, checkMayUse, SCRIPT_CHECK_TOOL } from "./schedule-check-rights.js";
import { SCRIPT_TOOL_OFF_CODE, type ScriptCheckRunner } from "./schedule-check-script.js";

/** Bounds the sandboxes kept busy and the calls to the mail service. */
const PARALLEL_LOOKS = 3;
const NOT_LOOKED_CODE = "AGENT_SCHEDULE_CHECK_UNAVAILABLE";
const NO_CHAT_CODE = "AGENT_SCHEDULE_CHECK_CHAT_UNAVAILABLE";

export type ScheduleLook = (check: DueScheduleCheck) => Promise<ScheduleCheckResult>;

export function createScheduleLook(dependencies: {
  readonly chatSandbox: typeof scheduleCheckRepository.chatSandbox;
  readonly mail: MailCheckRunner;
  readonly mayUse: CheckRight;
  readonly script: ScriptCheckRunner;
}): ScheduleLook {
  return async (check) => {
    if (check.kind === "mail") {
      return await dependencies.mail(
        { familyId: check.familyId, scope: check.scope, userId: check.authorUserId }, check.condition, check.state.position,
      );
    }
    if (!await dependencies.mayUse(check.familyId, SCRIPT_CHECK_TOOL)) return { errorCode: SCRIPT_TOOL_OFF_CODE, kind: "access_lost" };
    const sandbox = await dependencies.chatSandbox(check);
    // A script runs in the folders of its chat, and those are found through its conversation.
    if (sandbox === null) return { errorCode: NO_CHAT_CODE, kind: "unavailable" };
    return await dependencies.script({
      authorUserId: check.authorUserId, familyId: check.familyId, groupId: check.groupId, role: check.role, sandbox,
      scope: check.scope, script: check.condition, telegramChatId: check.telegramChatId, telegramChatType: check.telegramChatType, timezone: check.timezone,
    }, check.state.position);
  };
}

export interface ScheduleCheckCycleDependencies {
  readonly look: ScheduleLook;
  readonly now: () => Date;
  readonly repository: Pick<typeof scheduleCheckRepository, "claimDue" | "save" | "startRun">;
  /** Starts a run that has a session of its own; a wake-up is queued by the repository. */
  readonly startIsolated: (job: ClaimedAgentSchedule, now: Date) => Promise<void>;
}

export function createScheduleCheckCycle(dependencies: ScheduleCheckCycleDependencies) {
  async function lookOnce(check: DueScheduleCheck): Promise<ScheduleCheckResult> {
    try {
      return await dependencies.look(check);
    } catch (error) {
      console.error(JSON.stringify({ ...errorCauseFields(error), code: NOT_LOOKED_CODE, kind: check.kind, scheduleId: check.scheduleId }));
      return { errorCode: NOT_LOOKED_CODE, kind: "unavailable" };
    }
  }

  async function checkOne(check: DueScheduleCheck): Promise<void> {
    const started = performance.now();
    const look = await lookOnce(check);
    const durationMs = Math.round(performance.now() - started);
    // The look may have taken minutes: the next one counts from its end.
    const now = dependencies.now();
    const decision = decideScheduleCheck(check.state, look, now);
    let result: string;
    if (decision.wake === null) {
      await dependencies.repository.save(check, decision, now);
      result = "waiting";
    } else {
      const start = await dependencies.repository.startRun(check, decision, now);
      if (start.kind === "isolated") await dependencies.startIsolated(start.job, now);
      result = start.kind;
    }
    console.info(JSON.stringify({
      code: "AGENT_SCHEDULE_CHECK", durationMs, kind: check.kind, outcome: look.kind,
      ...("errorCode" in look ? { reason: look.errorCode } : {}),
      result, scheduleId: check.scheduleId, wake: decision.wake?.trigger ?? null,
    }));
  }

  return async function runDueChecks(now = dependencies.now()): Promise<number> {
    const due = await dependencies.repository.claimDue({ limit: AGENT_SCHEDULE_DISPATCH_BATCH_SIZE, now });
    const slots = new Sema(PARALLEL_LOOKS);
    await Promise.all(due.map(async (check) => {
      await slots.acquire();
      try {
        await checkOne(check);
      } catch (error) {
        console.error(JSON.stringify({ ...errorCauseFields(error), code: "AGENT_SCHEDULE_CHECK_DISPATCH_FAILED", scheduleId: check.scheduleId }));
      } finally {
        slots.release();
      }
    }));
    return due.length;
  };
}

export function dispatchDueScheduleChecks(
  dependencies: { readonly runScript: ScriptCheckRunner; readonly startInChat: ScheduledChatStart },
): Promise<number> {
  return createScheduleCheckCycle({
    look: createScheduleLook({ chatSandbox: (check) => scheduleCheckRepository.chatSandbox(check), mail: runMailCheck, mayUse: checkMayUse, script: dependencies.runScript }),
    now: () => new Date(),
    repository: scheduleCheckRepository,
    startIsolated: (job, now) => startClaimedAgentSchedule(dependencies.startInChat, job, now),
  })();
}
