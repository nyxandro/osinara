/**
 * Consolidated scheduled agent scenario mutation tool.
 *
 * Export:
 * - `manage_agent_schedule` lists the schedules and routes create, update, pause, resume, run-now and delete.
 *
 * Key constructs:
 * - Its input is described and checked in `agent-schedule-tool-input.ts`.
 * - A check the server makes without the model is tried once before it is saved (`schedule-check-trial.ts`): a broken
 *   script or a search nothing can be watched by is refused at once, and the answer shows what is there already.
 */
import { defineTool } from "../../runtime/tool.js";

import { requireAgentScheduleAuthorization } from "../agent-schedules/agent-schedule-context.js";
import { AGENT_SCHEDULE_PAUSE_NOTE } from "../agent-schedules/agent-schedule-limits.js";
import { AGENT_SCHEDULE_LIST_DESCRIPTION } from "../agent-schedules/agent-schedule-list-action.js";
import { agentScheduleRepository } from "../agent-schedules/agent-schedule-repository.js";
import { manageAgentScheduleSchema, requireManageAgentScheduleInput } from "../agent-schedules/agent-schedule-tool-input.js";
import { requireAgentScheduleTimeAhead } from "../agent-schedules/agent-schedule-validation.js";
import { SCHEDULE_CHECK_EXAMPLES } from "../schedule-checks/schedule-check-input.js";
import { tryScheduleCheck } from "../schedule-checks/schedule-check-trial.js";
import { type CallExamples, withCallExamples } from "../tool-call-examples.js";
import { requireScheduleChangeAllowed } from "../unattended-change.js";

const TOOL_DESCRIPTION = [
  "List, create, change, pause, resume, run now or delete an agent schedule: at the set time the agent runs with a scenario and sends the result. Load the schedules skill before a change: it holds the scenario, wake-up and watching rules.",
  "Not a reminder with ready-made text; that is manage_reminder. Take the id of an existing schedule from the list.",
  AGENT_SCHEDULE_LIST_DESCRIPTION,
  "Create payload: {\"action\":\"create\",\"executionContext\":\"isolated\",\"title\":\"Дайджест: новые модели ИИ\",\"firstRunAt\":\"2026-07-15T23:33:00+03:00\",\"timezone\":\"Europe/Moscow\",\"recurrence\":{\"kind\":\"daily\",\"interval\":1},\"scope\":\"personal\",\"scenarioPrompt\":\"What to collect, the sources, filters, the format of the final message and when not to send an empty report\",\"userRequest\":\"ежедневно в 23:33 МСК получать сводку\"}.",
  "executionContext is required in create: isolated is a separate run with an empty context for independent reports; conversation is a wake-up that continues the current task in this conversation with its whole history, and then maxRuns is required.",
  "To wait for a letter or another event, add check instead of a frequent recurrence: the server looks every few minutes at no cost and starts the run only on a find, for example \"check\":{\"mail\":\"from:support@shop.ru\",\"everyMinutes\":5} with \"recurrence\":{\"kind\":\"monthly\",\"interval\":1}. firstLook in the answer shows what matches already; that is not reported again.",
  "Update passes id and only the fields that change, never firstRunAt, timezone, scope or executionContext; keep the id instead of deleting and re-creating. Pause, resume, run_now and delete pass only action and id.",
  AGENT_SCHEDULE_PAUSE_NOTE,
  "To pause from the scenario itself, use schedule_id from scheduled_agent_run.",
  "Recurrence: once = {\"kind\":\"once\"}; a repeat = {\"kind\":\"hourly\",\"interval\":1} with kind minutely, hourly, daily, monthly or yearly and interval 1-365; weeks = {\"kind\":\"weekly\",\"interval\":1,\"daysOfWeek\":[1,2,3,4,5]}, ISO 1=Monday ... 7=Sunday.",
  "firstRunAt and nextRunAt are ISO datetimes with a UTC offset, timezone is IANA. scope: personal in a private chat, family in a registered family group.",
].join(" ");

export const MANAGE_AGENT_SCHEDULE_CALL_EXAMPLES: CallExamples = {
  list: { action: "list" },
  create: {
    isolated: {
      action: "create", executionContext: "isolated", title: "Дайджест: новые модели ИИ", firstRunAt: "2026-07-15T23:33:00+03:00",
      timezone: "Europe/Moscow", recurrence: { kind: "daily", interval: 1 }, scope: "personal",
      scenarioPrompt: "Собери новости о моделях ИИ за сутки из надёжных источников и пришли короткую сводку со ссылками; если новостей нет, промолчи.",
      userRequest: "ежедневно в 23:33 МСК получать сводку",
    },
    conversation: {
      action: "create", executionContext: "conversation", title: "Ждём доставку посылки", firstRunAt: "2026-07-15T12:00:00+03:00",
      timezone: "Europe/Moscow", recurrence: { kind: "once" }, check: SCHEDULE_CHECK_EXAMPLES.script, maxRuns: 5, scope: "personal",
      scenarioPrompt: "Страница посылки показала доставку: скажи об этом и останови пробуждение. В последний день без новостей скажи, что посылки всё нет.",
      userRequest: "скажи, когда привезут посылку",
    },
    watch: {
      action: "create", executionContext: "isolated", title: "Письма от поддержки магазина", check: SCHEDULE_CHECK_EXAMPLES.mail,
      firstRunAt: "2026-08-15T12:00:00+03:00", recurrence: { kind: "monthly", interval: 1 }, timezone: "Europe/Moscow", scope: "personal",
      scenarioPrompt: "Прочитай новые письма поддержки, перескажи суть и что нужно от человека. В свой день без новых писем промолчи.",
      userRequest: "сообщай о письмах поддержки магазина",
    },
  },
  update: { action: "update", id: "<id из списка action=list>", nextRunAt: "2026-07-16T09:00:00+03:00" },
  pause: { action: "pause", id: "<id из списка action=list>" },
  resume: { action: "resume", id: "<id из списка action=list>" },
  run_now: { action: "run_now", id: "<id из списка action=list>" },
  delete: { action: "delete", id: "<id из списка action=list>" },
};

const NO_CHECK_NOTE =
  "No check is set: the server looks for nothing, and you learn of a letter or an event only at your own runs. If this schedule waits for one, add `check` with action update now, before you tell the person it is being watched.";

/** The model has promised to watch and left the check out: only a schedule that hardly runs, or waits in the chat, may mean that. */
function maySitAndWait(schedule: { readonly executionContext: string; readonly recurrence: { readonly kind: string } }): boolean {
  return schedule.executionContext === "conversation" || ["monthly", "yearly"].includes(schedule.recurrence.kind);
}

function changedFields(values: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(values).filter((field) => field !== "id" && values[field] !== undefined);
}

export default withCallExamples(defineTool({
  // Repeating it after a crash is safe: its effect is keyed on the call id.
  replaySafe: true,
  description: TOOL_DESCRIPTION,
  inputSchema: manageAgentScheduleSchema,
  async execute(input, ctx) {
    const parsed = requireManageAgentScheduleInput(input);
    const authorization = requireAgentScheduleAuthorization(ctx);
    if (parsed.action === "list") return await agentScheduleRepository.list(authorization, parsed.page);
    requireScheduleChangeAllowed(ctx.session, {
      action: parsed.action,
      ...("id" in parsed ? { id: parsed.id } : {}),
      ...(parsed.action === "update" ? { fields: changedFields(parsed.values), id: parsed.values.id } : {}),
    });
    const trial = { getSandbox: () => ctx.getSandbox(), operationKey: ctx.callId };
    if (parsed.action === "create") {
      const { check, ...values } = parsed.values;
      requireAgentScheduleTimeAhead(values.firstRunAt, new Date(), values.timezone);
      const tried = check === undefined ? null : await tryScheduleCheck(authorization, { action: "create", check, ...values }, trial);
      const schedule = await agentScheduleRepository.create(authorization, {
        ...values, ...(tried === null ? {} : { check: tried.check }), operationKey: ctx.callId,
      });
      return { ...schedule, ...tried?.report, ...(tried === null && maySitAndWait(values) ? { checkNote: NO_CHECK_NOTE } : {}) };
    }
    if (parsed.action === "update") {
      const { check, id, ...values } = parsed.values;
      if (values.nextRunAt !== undefined) requireAgentScheduleTimeAhead(values.nextRunAt, new Date(), "UTC");
      const tried = check === undefined || check === null ? null : await tryScheduleCheck(authorization, { action: "update", check, id, ...values }, trial);
      const schedule = await agentScheduleRepository.update(authorization, id, {
        ...values, ...(check === undefined ? {} : { check: tried === null ? null : tried.check }), operationKey: ctx.callId,
      });
      return { ...schedule, ...tried?.report };
    }
    if (parsed.action === "pause" || parsed.action === "resume") {
      return await agentScheduleRepository.update(authorization, parsed.id, {
        enabled: parsed.action === "resume",
        operationKey: ctx.callId,
      });
    }
    if (parsed.action === "run_now") {
      return await agentScheduleRepository.runNow(authorization, parsed.id, ctx.callId);
    }

    return {
      deleted: await agentScheduleRepository.delete(authorization, parsed.id, ctx.callId),
    };
  },
}), MANAGE_AGENT_SCHEDULE_CALL_EXAMPLES);
