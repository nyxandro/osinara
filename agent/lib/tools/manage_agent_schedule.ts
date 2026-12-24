/**
 * Consolidated scheduled agent scenario mutation tool.
 *
 * Export:
 * - `manage_agent_schedule` lists the schedules and routes create, update, pause, resume, run-now and delete.
 *
 * Key constructs:
 * - Object-shaped model schema publishes machine-visible actions without a root JSON Schema union.
 * - Exact nested recurrence variants describe one-time and minute-to-year schedules.
 * - A semantic parser validates execution input before trusted boundaries run.
 * - A monitor's check runs once in the turn's own sandbox before it is saved: a broken script is
 *   refused at once, and an event that already happened is reported now instead of watched for.
 */
import { defineTool } from "../../runtime/tool.js";
import { z } from "zod";

import {
  AGENT_SCHEDULE_PROMPT_MAX_LENGTH,
  AGENT_SCHEDULE_RECURRENCE_INTERVAL_MAX,
  AGENT_SCHEDULE_TITLE_MAX_LENGTH,
  AGENT_SCHEDULE_USER_REQUEST_MAX_LENGTH,
} from "../agent-schedules/agent-schedule-config.js";
import { requireAgentScheduleAuthorization } from "../agent-schedules/agent-schedule-context.js";
import {
  AGENT_SCHEDULE_LIST_DESCRIPTION,
  AGENT_SCHEDULE_LIST_FIELDS,
  requireAgentScheduleListPage,
} from "../agent-schedules/agent-schedule-list-action.js";
import { agentScheduleRepository } from "../agent-schedules/agent-schedule-repository.js";
import { AGENT_SCHEDULE_SIMPLE_RECURRENCE_KINDS, type AgentScheduleSimpleRecurrenceKind } from "../agent-schedules/agent-schedule-record.js";
import { agentScheduleRecurrenceSchema } from "../agent-schedules/agent-schedule-recurrence-schema.js";
import type { AgentScheduleInputRecurrence } from "../agent-schedules/agent-schedule-validation.js";
import { AppError } from "../app-error.js";
import { SCHEDULE_CHECK_COMMAND_MAX_LENGTH } from "../agent-schedules/agent-schedule-check-contract.js";
import { resolveCreatedScheduleCheck } from "../agent-schedules/agent-schedule-check-policy.js";
import { scheduleCheckRepository } from "../agent-schedules/agent-schedule-check-repository.js";
import { runScheduleCheckIn } from "../agent-schedules/agent-schedule-check-runner.js";
import { withCallExamples, type CallExamples } from "../tool-call-examples.js";
import { requireOnlyFields as requireKnownFields } from "../tool-input-validation.js";
import { requireScheduleChangeAllowed } from "../unattended-change.js";
import { escapeUntrustedContextJson } from "../untrusted-context-json.js";
import { AGENT_SCHEDULE_PAUSE_NOTE, agentScheduleMaxRunsField, requireAgentScheduleMaxRuns } from "../agent-schedules/agent-schedule-limits.js";

const TOOL_ACTIONS = ["list", "create", "update", "pause", "resume", "run_now", "delete"] as const;
const RECURRENCE_KINDS = ["once", ...AGENT_SCHEDULE_SIMPLE_RECURRENCE_KINDS, "weekly"] as const;
const SCOPES = ["personal", "family"] as const;
const EXECUTION_CONTEXTS = ["conversation", "isolated"] as const;
const ISO_OFFSET_PATTERN = /(?:Z|[+-]\d{2}:\d{2})$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const AGENT_SCHEDULE_TIMEZONE_MAX_LENGTH = 100;

type ToolAction = (typeof TOOL_ACTIONS)[number];
type ScheduleScope = (typeof SCOPES)[number];

const TOP_LEVEL_FIELDS = [
  "checkCommand",
  "checkUntil",
  "maxRuns",
  "action",
  "cursor",
  "executionContext",
  "firstRunAt",
  "id",
  "limit",
  "nextRunAt",
  "recurrence",
  "scenarioPrompt",
  "scope",
  "timezone",
  "title",
  "userRequest",
] as const;

const manageAgentScheduleSchema = z.object({
  checkCommand: z.string().max(SCHEDULE_CHECK_COMMAND_MAX_LENGTH).optional()
    .describe("Turns a conversation wake-up into a monitor: a Bash check the scheduler runs without you."),
  checkUntil: z.string().optional().describe("With checkCommand: the end of the watch, ISO with a UTC offset."),
  maxRuns: agentScheduleMaxRunsField.optional(),
  action: z.enum(TOOL_ACTIONS),
  ...AGENT_SCHEDULE_LIST_FIELDS,
  executionContext: z.enum(EXECUTION_CONTEXTS).optional().describe("Only in create: conversation or isolated."),
  firstRunAt: z.string().optional().describe("Only in create: the first run, for example 2026-07-15T23:33:00+03:00."),
  id: z.string().optional().describe("The id from the list; for every action except list and create."),
  nextRunAt: z.string().optional().describe("Only in update: the time of the next run with a UTC offset; the rhythm goes on from it. A wake-up sets its own next check with it, at least 5 minutes ahead."),
  recurrence: agentScheduleRecurrenceSchema.optional(),
  scenarioPrompt: z.string().max(AGENT_SCHEDULE_PROMPT_MAX_LENGTH).optional().describe("The task for the agent on every run. A run sends what a live answer in this chat sends, but saves no memory, changes no notes or skills and gets no answer back: the schedules skill lists what it cannot do and how a read button stops repeats."),
  scope: z.enum(SCOPES).optional().describe("Only in create."),
  timezone: z.string().max(AGENT_SCHEDULE_TIMEZONE_MAX_LENGTH).optional().describe("Only in create: IANA, for example Europe/Moscow."),
  title: z.string().max(AGENT_SCHEDULE_TITLE_MAX_LENGTH).optional().describe("A short name for the list of schedules."),
  userRequest: z.string().max(AGENT_SCHEDULE_USER_REQUEST_MAX_LENGTH).optional().describe("The person's request with their limits: what they agree to and what to ask them about. Only a turn with the person changes it, never a wake-up."),
}).strict();

const INPUT_ERROR_CODE = "AGENT_SCHEDULE_INPUT_INVALID";

function inputError(message: string): never {
  throw new AppError(INPUT_ERROR_CODE, message);
}

function requireOnlyFields(input: Record<string, unknown>, allowedFields: readonly string[], label: string): void {
  requireKnownFields(input, allowedFields, label, INPUT_ERROR_CODE);
}

function requiredString(
  input: Record<string, unknown>,
  key: string,
  example: string,
  maxLength?: number,
): string {
  const value = input[key];
  if (typeof value !== "string" || value.trim() === "") {
    inputError(`Поле ${key} обязательно и должно быть строкой. Пример: ${example}`);
  }
  if (maxLength !== undefined && value.length > maxLength) {
    inputError(`Поле ${key} должно быть не длиннее ${maxLength} символов. Пример: ${example}`);
  }
  return value;
}

function optionalString(
  input: Record<string, unknown>,
  key: string,
  example: string,
  maxLength: number,
): string | undefined {
  if (input[key] === undefined) return undefined;
  return requiredString(input, key, example, maxLength);
}

function requireAction(input: Record<string, unknown>): ToolAction {
  const action = input.action;
  if (typeof action !== "string" || !TOOL_ACTIONS.includes(action as ToolAction)) {
    inputError(
      "Для manage_agent_schedule передайте action: " +
        `${TOOL_ACTIONS.join(" | ")}. Пример create: {"action":"create",...}`,
    );
  }
  return action as ToolAction;
}

function requiredUuid(input: Record<string, unknown>): string {
  const id = requiredString(
    input,
    "id",
    "00000000-0000-4000-8000-000000000001",
  );
  if (!UUID_PATTERN.test(id)) {
    inputError("Поле id должно быть UUID существующего агентного расписания из manage_agent_schedule с action=list");
  }
  return id;
}

function requiredDate(input: Record<string, unknown>, key: string): Date {
  const value = requiredString(input, key, "2026-07-15T23:33:00+03:00");
  if (!ISO_OFFSET_PATTERN.test(value)) {
    inputError(`Поле ${key} должно быть ISO datetime с UTC offset, например 2026-07-15T23:33:00+03:00`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    inputError(`Поле ${key} содержит некорректную дату. Пример: 2026-07-15T23:33:00+03:00`);
  }
  return date;
}

function optionalDate(input: Record<string, unknown>, key: string): Date | undefined {
  if (input[key] === undefined) return undefined;
  return requiredDate(input, key);
}

function requiredScope(input: Record<string, unknown>): ScheduleScope {
  const scope = requiredString(input, "scope", "personal");
  if (!SCOPES.includes(scope as ScheduleScope)) {
    inputError("Поле scope должно быть personal или family");
  }
  return scope as ScheduleScope;
}

function recurrenceObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    inputError(
      "Поле recurrence должно быть объектом. Примеры: " +
        "{\"kind\":\"once\"}, {\"kind\":\"daily\",\"interval\":1}, " +
        "{\"kind\":\"weekly\",\"interval\":1,\"daysOfWeek\":[1,2,3,4,5]}",
    );
  }
  const recurrence = raw as Record<string, unknown>;
  requireOnlyFields(recurrence, ["daysOfWeek", "interval", "kind"], "recurrence");
  return recurrence;
}

function requiredInterval(raw: unknown, example: string): number {
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > AGENT_SCHEDULE_RECURRENCE_INTERVAL_MAX
  ) {
    inputError(
      `Для ${example} recurrence передайте recurrence: ` +
        (example === "weekly"
          ? "{\"kind\":\"weekly\",\"interval\":1,\"daysOfWeek\":[1,2,3,4,5]}"
          : JSON.stringify({ kind: example, interval: 1 })),
    );
  }
  return raw;
}

function requiredDaysOfWeek(raw: unknown): number[] {
  if (
    !Array.isArray(raw) ||
    raw.length < 1 ||
    raw.length > 7 ||
    raw.some((day) => typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7)
  ) {
    inputError(
      "Для weekly recurrence передайте daysOfWeek как ISO-дни недели 1-7, например [1,2,3,4,5] для будней",
    );
  }
  return raw;
}

function requiredRecurrence(raw: unknown): AgentScheduleInputRecurrence {
  const recurrence = recurrenceObject(raw);
  const kind = recurrence.kind;
  if (typeof kind !== "string" || !RECURRENCE_KINDS.includes(kind as never)) {
    inputError(`Поле recurrence.kind должно быть одним из: ${RECURRENCE_KINDS.join(", ")}`);
  }
  if (kind === "once") {
    if (recurrence.interval !== undefined || recurrence.daysOfWeek !== undefined) {
      inputError("Для once recurrence передайте только recurrence: {\"kind\":\"once\"}");
    }
    return { kind: "once" };
  }
  if (kind !== "weekly") {
    if (recurrence.daysOfWeek !== undefined) {
      inputError(`Для ${kind} recurrence не передавайте daysOfWeek; используйте recurrence: ${JSON.stringify({ kind, interval: 1 })}`);
    }
    return { interval: requiredInterval(recurrence.interval, kind), kind: kind as AgentScheduleSimpleRecurrenceKind };
  }
  return {
    daysOfWeek: requiredDaysOfWeek(recurrence.daysOfWeek),
    interval: requiredInterval(recurrence.interval, "weekly"),
    kind: "weekly",
  };
}

function optionalRecurrence(raw: unknown): AgentScheduleInputRecurrence | undefined {
  return raw === undefined ? undefined : requiredRecurrence(raw);
}

function requiredExecutionContext(input: Record<string, unknown>): (typeof EXECUTION_CONTEXTS)[number] {
  const value = input.executionContext;
  if (typeof value !== "string" || !EXECUTION_CONTEXTS.includes(value as never)) {
    inputError(
      "Поле executionContext обязательно: conversation — пробуждение в этом разговоре со всей историей, " +
        "isolated — отдельный запуск с пустым контекстом",
    );
  }
  return value as (typeof EXECUTION_CONTEXTS)[number];
}

function optionalCheckCommand(input: Record<string, unknown>): string | undefined {
  const value = input.checkCommand;
  if (value === undefined) return undefined;
  if (typeof value !== "string") inputError("Поле checkCommand должно быть строкой с Bash-скриптом проверки");
  return value;
}

function requireCreateInput(input: Record<string, unknown>) {
  requireOnlyFields(input, [
    "checkCommand",
    "checkUntil",
    "maxRuns",
    "action",
    "executionContext",
    "firstRunAt",
    "recurrence",
    "scenarioPrompt",
    "scope",
    "timezone",
    "title",
    "userRequest",
  ], "action=create");
  return {
    checkCommand: optionalCheckCommand(input),
    checkUntil: optionalDate(input, "checkUntil"),
    executionContext: requiredExecutionContext(input),
    firstRunAt: requiredDate(input, "firstRunAt"),
    maxRuns: requireAgentScheduleMaxRuns(input.maxRuns),
    recurrence: requiredRecurrence(input.recurrence),
    scenarioPrompt: requiredString(
      input,
      "scenarioPrompt",
      "Собери краткую сводку...",
      AGENT_SCHEDULE_PROMPT_MAX_LENGTH,
    ),
    scope: requiredScope(input),
    timezone: requiredString(
      input,
      "timezone",
      "Europe/Moscow",
      AGENT_SCHEDULE_TIMEZONE_MAX_LENGTH,
    ),
    title: requiredString(
      input,
      "title",
      "Дайджест: новые модели ИИ",
      AGENT_SCHEDULE_TITLE_MAX_LENGTH,
    ),
    userRequest: requiredString(
      input,
      "userRequest",
      "ежедневно в 23:33 получать сводку",
      AGENT_SCHEDULE_USER_REQUEST_MAX_LENGTH,
    ),
  };
}

function requireUpdateInput(input: Record<string, unknown>) {
  requireOnlyFields(input, [
    "checkCommand",
    "checkUntil",
    "maxRuns",
    "action",
    // MiniMax may materialize these known create-only siblings from the shared root schema.
    "executionContext",
    "firstRunAt",
    "id",
    "nextRunAt",
    "recurrence",
    "scenarioPrompt",
    "scope",
    "timezone",
    "title",
    "userRequest",
  ], "action=update");
  const nextRunAt = optionalDate(input, "nextRunAt");
  const checkCommand = optionalCheckCommand(input);
  const checkUntil = optionalDate(input, "checkUntil");
  const maxRuns = requireAgentScheduleMaxRuns(input.maxRuns);
  const recurrence = optionalRecurrence(input.recurrence);
  const scenarioPrompt = optionalString(
    input,
    "scenarioPrompt",
    "Собери краткую сводку...",
    AGENT_SCHEDULE_PROMPT_MAX_LENGTH,
  );
  const title = optionalString(
    input,
    "title",
    "Дайджест: новые модели ИИ",
    AGENT_SCHEDULE_TITLE_MAX_LENGTH,
  );
  const userRequest = optionalString(
    input,
    "userRequest",
    "ежедневно в 23:33 получать сводку",
    AGENT_SCHEDULE_USER_REQUEST_MAX_LENGTH,
  );
  if (
    nextRunAt === undefined &&
    checkCommand === undefined &&
    checkUntil === undefined &&
    maxRuns === undefined &&
    recurrence === undefined &&
    scenarioPrompt === undefined &&
    title === undefined &&
    userRequest === undefined
  ) {
    inputError("Для action=update передайте хотя бы одно поле изменения: checkCommand, checkUntil, maxRuns, nextRunAt, recurrence, scenarioPrompt, title или userRequest");
  }
  return { checkCommand, checkUntil, id: requiredUuid(input), maxRuns, nextRunAt, recurrence, scenarioPrompt, title, userRequest };
}

function requireIdOnlyInput(input: Record<string, unknown>, action: ToolAction): string {
  requireOnlyFields(input, ["action", "id"], `action=${action}`);
  return requiredUuid(input);
}

function requireManageAgentScheduleInput(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    inputError("Для manage_agent_schedule передайте JSON-объект с обязательным полем action");
  }
  const payload = input as Record<string, unknown>;
  requireOnlyFields(payload, TOP_LEVEL_FIELDS, "manage_agent_schedule");
  const action = requireAction(payload);

  if (action === "list") return { action, page: requireAgentScheduleListPage(payload) } as const;
  if (action === "create") return { action, values: requireCreateInput(payload) } as const;
  if (action === "update") return { action, values: requireUpdateInput(payload) } as const;
  return { action, id: requireIdOnlyInput(payload, action) } as const;
}

/** A monitor is saved only with a check that works and has not fired yet. */
async function requireCheckWaiting(sandbox: Parameters<typeof runScheduleCheckIn>[0], command: string): Promise<void> {
  const outcome = await runScheduleCheckIn(sandbox, command);
  if (outcome.kind === "failed") {
    throw new AppError(
      outcome.errorCode,
      `Проверка не прошла пробный запуск: код выхода ${outcome.exitCode}, ${escapeUntrustedContextJson(outcome.detail)}. ` +
        "Монитор не сохранён: исправьте checkCommand и повторите",
    );
  }
  if (outcome.kind === "fired") {
    throw new AppError(
      "AGENT_SCHEDULE_CHECK_ALREADY_FIRED",
      `Условие уже выполнено, монитор не сохранён. Проверка напечатала: ${escapeUntrustedContextJson(outcome.output)}. ` +
        "Сообщите результат человеку сейчас",
    );
  }
}

const TOOL_DESCRIPTION = [
  "List, create, change, pause, resume, run now or delete an agent schedule: at the set time the agent runs with a scenario and sends the result. Load the schedules skill before a change: it holds the scenario, wake-up and monitor rules.",
  "Not a reminder with ready-made text; that is manage_reminder. Take the id of an existing schedule from the list.",
  AGENT_SCHEDULE_LIST_DESCRIPTION,
  "Create payload: {\"action\":\"create\",\"executionContext\":\"isolated\",\"title\":\"Дайджест: новые модели ИИ\",\"firstRunAt\":\"2026-07-15T23:33:00+03:00\",\"timezone\":\"Europe/Moscow\",\"recurrence\":{\"kind\":\"daily\",\"interval\":1},\"scope\":\"personal\",\"scenarioPrompt\":\"What to collect, the sources, filters, the format of the final message and when not to send an empty report\",\"userRequest\":\"ежедневно в 23:33 МСК получать сводку\"}.",
  "executionContext is required in create: isolated is a separate run with an empty context for independent reports; conversation is a wake-up that continues the current task in this conversation with its whole history, and then maxRuns is required.",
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
      timezone: "Europe/Moscow", recurrence: { kind: "minutely", interval: 30 }, maxRuns: 12, scope: "personal",
      scenarioPrompt: "Проверь статус посылки по ссылке из разговора; когда она доставлена, скажи об этом и останови пробуждение.",
      userRequest: "скажи, когда привезут посылку",
    },
  },
  update: { action: "update", id: "<id из списка action=list>", nextRunAt: "2026-07-16T09:00:00+03:00" },
  pause: { action: "pause", id: "<id из списка action=list>" },
  resume: { action: "resume", id: "<id из списка action=list>" },
  run_now: { action: "run_now", id: "<id из списка action=list>" },
  delete: { action: "delete", id: "<id из списка action=list>" },
};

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
    });
    if (parsed.action === "create") {
      // Settings are refused before the script runs, so an invalid monitor never executes anything.
      resolveCreatedScheduleCheck(parsed.values, new Date());
    }
    if ((parsed.action === "create" || parsed.action === "update") && parsed.values.checkCommand !== undefined) {
      const preflight = await scheduleCheckRepository.prepareChange(authorization, {
        ...(parsed.action === "update" ? { id: parsed.values.id } : {}),
        operationKey: ctx.callId,
      });
      // A replayed call returns what it already saved; trying its check again could only mislead.
      if (preflight === "ready") await requireCheckWaiting(await ctx.getSandbox(), parsed.values.checkCommand);
    }
    if (parsed.action === "create") {
      return await agentScheduleRepository.create(authorization, {
        ...parsed.values,
        operationKey: ctx.callId,
      });
    }
    if (parsed.action === "update") {
      const { id, ...values } = parsed.values;
      return await agentScheduleRepository.update(authorization, id, {
        ...values,
        operationKey: ctx.callId,
      });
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
