/**
 * The input of `manage_agent_schedule`: its schema for the model and its own check before anything trusted runs.
 *
 * Exports:
 * - `manageAgentScheduleSchema`: one flat object with an `action`; exact recurrence variants, no root union.
 * - `requireManageAgentScheduleInput`: the payload of one action, or a refusal that says what to send instead.
 */
import { z } from "zod";

import { AppError } from "../app-error.js";
import { readScheduleCheck, scheduleCheckField } from "../schedule-checks/schedule-check-input.js";
import { requireOnlyFields as requireKnownFields } from "../tool-input-validation.js";
import {
  AGENT_SCHEDULE_PROMPT_MAX_LENGTH,
  AGENT_SCHEDULE_RECURRENCE_INTERVAL_MAX,
  AGENT_SCHEDULE_TITLE_MAX_LENGTH,
  AGENT_SCHEDULE_USER_REQUEST_MAX_LENGTH,
} from "./agent-schedule-config.js";
import { agentScheduleMaxRunsField, requireAgentScheduleMaxRuns } from "./agent-schedule-limits.js";
import { AGENT_SCHEDULE_LIST_FIELDS, requireAgentScheduleListPage } from "./agent-schedule-list-action.js";
import { AGENT_SCHEDULE_SIMPLE_RECURRENCE_KINDS, type AgentScheduleSimpleRecurrenceKind } from "./agent-schedule-record.js";
import { agentScheduleRecurrenceSchema } from "./agent-schedule-recurrence-schema.js";
import type { AgentScheduleInputRecurrence } from "./agent-schedule-validation.js";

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
  "check",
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

export const manageAgentScheduleSchema = z.object({
  maxRuns: agentScheduleMaxRunsField.optional(),
  action: z.enum(TOOL_ACTIONS),
  ...AGENT_SCHEDULE_LIST_FIELDS,
  executionContext: z.enum(EXECUTION_CONTEXTS).optional().describe("Only in create: conversation or isolated."),
  firstRunAt: z.string().optional().describe("Only in create: the first run, for example 2026-07-15T23:33:00+03:00."),
  id: z.string().optional().describe("The id from the list; for every action except list and create."),
  nextRunAt: z.string().optional().describe("Only in update: the time of the next run with a UTC offset; the rhythm goes on from it. A wake-up sets its own next check with it, at least 5 minutes ahead."),
  recurrence: agentScheduleRecurrenceSchema.optional(),
  // The model fills the fields in this order: at the head of the list it left the check out, starting with `action`.
  check: scheduleCheckField.optional(),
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

function requireCreateInput(input: Record<string, unknown>) {
  requireOnlyFields(input, [
    "check",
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
    // A new schedule has no check to take away: null means the same as leaving the field out.
    check: readScheduleCheck(input.check) ?? undefined,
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
    "check",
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
  const check = readScheduleCheck(input.check);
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
    check === undefined &&
    maxRuns === undefined &&
    recurrence === undefined &&
    scenarioPrompt === undefined &&
    title === undefined &&
    userRequest === undefined
  ) {
    inputError("Для action=update передайте хотя бы одно поле изменения: check, maxRuns, nextRunAt, recurrence, scenarioPrompt, title или userRequest");
  }
  return { check, id: requiredUuid(input), maxRuns, nextRunAt, recurrence, scenarioPrompt, title, userRequest };
}

function requireIdOnlyInput(input: Record<string, unknown>, action: ToolAction): string {
  requireOnlyFields(input, ["action", "id"], `action=${action}`);
  return requiredUuid(input);
}

export function requireManageAgentScheduleInput(input: unknown) {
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
