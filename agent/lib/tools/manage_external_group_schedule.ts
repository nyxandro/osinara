/**
 * Owner-only external Telegram group schedule management tool.
 *
 * Export:
 * - `manage_external_group_schedule` lists and mutates durable automations targeting external groups.
 *
 * Key constructs:
 * - Destination group identity and chat type are resolved from PostgreSQL, never model input.
 * - Each schedule persists an explicit safe capability subset and optional retained-history window.
 * - Approval and execution share one non-throwing parser; only execution rethrows invalid input.
 */
import { defineTool } from "../../runtime/tool.js";
import { z } from "zod";

import {
  AGENT_SCHEDULE_PROMPT_MAX_LENGTH,
  AGENT_SCHEDULE_TITLE_MAX_LENGTH,
  AGENT_SCHEDULE_USER_REQUEST_MAX_LENGTH,
} from "../agent-schedules/agent-schedule-config.js";
import { externalAgentScheduleRepository } from "../agent-schedules/external-agent-schedule-repository.js";
import { agentScheduleRecurrenceSchema } from "../agent-schedules/agent-schedule-recurrence-schema.js";
import {
  OFFERED_EXTERNAL_SCHEDULE_CAPABILITIES,
  type ExternalScheduleCapability,
} from "../agent-schedules/external-agent-schedule-policy.js";
import { AppError } from "../app-error.js";
import { AGENT_SCHEDULE_PAUSE_NOTE, agentScheduleMaxRunsField } from "../agent-schedules/agent-schedule-limits.js";
import { requirePrivateTelegramOwner } from "../family-context.js";
import { withCallExamples, type CallExamples } from "../tool-call-examples.js";
import { requirePersonTurn } from "../unattended-change.js";

const ACTIONS = ["create", "delete", "pause", "resume", "run_now", "status", "update"] as const;
const ISO_OFFSET_PATTERN = /(?:Z|[+-]\d{2}:\d{2})$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const TELEGRAM_CHAT_ID_PATTERN = /^-\d+$/u;
const HISTORY_WINDOW_MAX_DAYS = 365;
const TIMEZONE_MAX_LENGTH = 100;

const toolSchema = z.object({
  maxRuns: agentScheduleMaxRunsField.optional(),
  action: z.enum(ACTIONS),
  capabilityAllowlist: z.array(z.enum(OFFERED_EXTERNAL_SCHEDULE_CAPABILITIES)).max(
    OFFERED_EXTERNAL_SCHEDULE_CAPABILITIES.length,
  ).optional(),
  firstRunAt: z.string().optional(),
  historyWindowDays: z.number().int().min(1).max(HISTORY_WINDOW_MAX_DAYS).nullable().optional(),
  id: z.string().optional(),
  nextRunAt: z.string().optional(),
  recurrence: agentScheduleRecurrenceSchema.optional(),
  scenarioPrompt: z.string().max(AGENT_SCHEDULE_PROMPT_MAX_LENGTH).optional(),
  telegramChatId: z.string().optional(),
  timezone: z.string().max(TIMEZONE_MAX_LENGTH).optional(),
  title: z.string().max(AGENT_SCHEDULE_TITLE_MAX_LENGTH).optional(),
  userRequest: z.string().max(AGENT_SCHEDULE_USER_REQUEST_MAX_LENGTH).optional(),
}).strict();

type ToolInput = z.infer<typeof toolSchema>;
type ToolAction = ToolInput["action"];
type Recurrence = z.infer<typeof agentScheduleRecurrenceSchema>;
type ParseFailure = { error: AppError; success: false };
type ParseResult<T> = ParseFailure | { data: T; success: true };
type ParsedInput =
  | { action: "status"; telegramChatId: string | null }
  | {
      action: "create";
      maxRuns?: number | null;
      capabilityAllowlist: ExternalScheduleCapability[];
      firstRunAt: Date;
      historyWindowDays?: number;
      recurrence: Recurrence;
      scenarioPrompt: string;
      telegramChatId: string;
      timezone: string;
      title: string;
      userRequest: string;
    }
  | {
      action: "update";
      changes: {
        maxRuns?: number | null;
        capabilityAllowlist?: ExternalScheduleCapability[];
        historyWindowDays?: number | null;
        nextRunAt?: Date;
        recurrence?: Recurrence;
        scenarioPrompt?: string;
        title?: string;
        userRequest?: string;
      };
      id: string;
    }
  | { action: "delete" | "pause" | "resume" | "run_now"; id: string };

const INPUT_ERROR_CODE = "AGENT_EXTERNAL_SCHEDULE_INPUT_INVALID";

function invalidInput(message: string): ParseFailure {
  return { error: new AppError(INPUT_ERROR_CODE, message), success: false };
}

function parsed<T>(data: T): ParseResult<T> {
  return { data, success: true };
}

function exactFields(
  input: ToolInput,
  allowed: readonly (keyof ToolInput)[],
  action: ToolAction,
): ParseFailure | null {
  const allowlist = new Set<keyof ToolInput>(allowed);
  const extra = Object.keys(input).filter((key) => !allowlist.has(key as keyof ToolInput));
  if (extra.length > 0) {
    return invalidInput(`Для action=${action} не передавайте поля: ${extra.join(", ")}`);
  }
  return null;
}

function requiredString<K extends keyof ToolInput>(input: ToolInput, key: K): ParseResult<string> {
  const value = input[key];
  if (typeof value !== "string" || value.trim() === "") {
    return invalidInput(`Для action=${input.action} обязательно непустое поле ${String(key)}`);
  }
  return parsed(value);
}

function requiredDate(input: ToolInput, key: "firstRunAt" | "nextRunAt"): ParseResult<Date> {
  const value = requiredString(input, key);
  if (!value.success) return value;
  if (!ISO_OFFSET_PATTERN.test(value.data)) {
    return invalidInput(
      `${key} должен быть ISO datetime с UTC offset, например 2026-08-17T09:00:00+03:00`,
    );
  }
  const date = new Date(value.data);
  if (Number.isNaN(date.getTime())) return invalidInput(`${key} содержит некорректную дату`);
  return parsed(date);
}

function requiredChatId(input: ToolInput): ParseResult<string> {
  const value = requiredString(input, "telegramChatId");
  if (!value.success) return value;
  if (!TELEGRAM_CHAT_ID_PATTERN.test(value.data)) {
    return invalidInput(
      "telegramChatId должен быть точным ID зарегистрированной Telegram-группы из status",
    );
  }
  return value;
}

function requiredId(input: ToolInput): ParseResult<string> {
  const value = requiredString(input, "id");
  if (!value.success) return value;
  if (!UUID_PATTERN.test(value.data)) {
    return invalidInput("id должен быть UUID расписания из action=status");
  }
  return value;
}

function capabilityAllowlist(input: ToolInput): ParseResult<ExternalScheduleCapability[]> {
  const capabilities = input.capabilityAllowlist;
  if (!capabilities) return invalidInput("Для action=create обязательно поле capabilityAllowlist");
  if (new Set(capabilities).size !== capabilities.length) {
    return invalidInput("capabilityAllowlist не должен содержать повторы");
  }
  return parsed([...capabilities]);
}

function parseSemanticInput(input: ToolInput): ParseResult<ParsedInput> {
  if (input.action === "status") {
    const fieldsError = exactFields(input, ["action", "telegramChatId"], input.action);
    if (fieldsError) return fieldsError;
    if (input.telegramChatId === undefined) {
      return parsed({ action: input.action, telegramChatId: null });
    }
    const telegramChatId = requiredChatId(input);
    if (!telegramChatId.success) return telegramChatId;
    return parsed({
      action: input.action,
      telegramChatId: telegramChatId.data,
    });
  }
  if (input.action === "create") {
    const fieldsError = exactFields(input, [
      "maxRuns",
      "action",
      "capabilityAllowlist",
      "firstRunAt",
      "historyWindowDays",
      "recurrence",
      "scenarioPrompt",
      "telegramChatId",
      "timezone",
      "title",
      "userRequest",
    ], input.action);
    if (fieldsError) return fieldsError;
    if (!input.recurrence) return invalidInput("Для action=create обязательно поле recurrence");
    const historyWindowDays = input.historyWindowDays;
    if (historyWindowDays === null) {
      return invalidInput("Для отключённого history snapshot не передавайте historyWindowDays");
    }
    const capabilities = capabilityAllowlist(input);
    if (!capabilities.success) return capabilities;
    const firstRunAt = requiredDate(input, "firstRunAt");
    if (!firstRunAt.success) return firstRunAt;
    const scenarioPrompt = requiredString(input, "scenarioPrompt");
    if (!scenarioPrompt.success) return scenarioPrompt;
    const telegramChatId = requiredChatId(input);
    if (!telegramChatId.success) return telegramChatId;
    const timezone = requiredString(input, "timezone");
    if (!timezone.success) return timezone;
    const title = requiredString(input, "title");
    if (!title.success) return title;
    const userRequest = requiredString(input, "userRequest");
    if (!userRequest.success) return userRequest;
    return parsed({
      action: input.action,
      capabilityAllowlist: capabilities.data,
      firstRunAt: firstRunAt.data,
      maxRuns: input.maxRuns,
      historyWindowDays,
      recurrence: input.recurrence,
      scenarioPrompt: scenarioPrompt.data,
      telegramChatId: telegramChatId.data,
      timezone: timezone.data,
      title: title.data,
      userRequest: userRequest.data,
    });
  }
  if (input.action === "update") {
    const fieldsError = exactFields(input, [
      "maxRuns",
      "action",
      "capabilityAllowlist",
      "historyWindowDays",
      "id",
      "nextRunAt",
      "recurrence",
      "scenarioPrompt",
      "title",
      "userRequest",
    ], input.action);
    if (fieldsError) return fieldsError;
    const nextRunAt = input.nextRunAt === undefined
      ? parsed<Date | undefined>(undefined)
      : requiredDate(input, "nextRunAt");
    if (!nextRunAt.success) return nextRunAt;
    const changes = {
      maxRuns: input.maxRuns,
      capabilityAllowlist: input.capabilityAllowlist,
      historyWindowDays: input.historyWindowDays,
      nextRunAt: nextRunAt.data,
      recurrence: input.recurrence,
      scenarioPrompt: input.scenarioPrompt,
      title: input.title,
      userRequest: input.userRequest,
    };
    if (Object.values(changes).every((value) => value === undefined)) {
      return invalidInput("Для action=update передайте хотя бы одно поле изменения");
    }
    if (input.capabilityAllowlist && new Set(input.capabilityAllowlist).size !== input.capabilityAllowlist.length) {
      return invalidInput("capabilityAllowlist не должен содержать повторы");
    }
    const id = requiredId(input);
    if (!id.success) return id;
    return parsed({ action: input.action, changes, id: id.data });
  }

  const fieldsError = exactFields(input, ["action", "id"], input.action);
  if (fieldsError) return fieldsError;
  const id = requiredId(input);
  if (!id.success) return id;
  return parsed({ action: input.action, id: id.data });
}

function parseInput(input: unknown): ParseResult<ParsedInput> {
  // Schema errors and action-level semantic errors share the same stable application error.
  const schema = toolSchema.safeParse(input);
  if (!schema.success) {
    return invalidInput(
      "Входные данные не соответствуют схеме manage_external_group_schedule. Проверьте обязательные поля и их типы",
    );
  }
  return parseSemanticInput(schema.data);
}

function requireParsedInput(input: unknown): ParsedInput {
  const result = parseInput(input);
  if (!result.success) throw result.error;
  return result.data;
}

const TOOL_DESCRIPTION = [
  "Owner-only automations that start a separate agent on a schedule and deliver the result to a registered external Telegram group. Load the group-admin skill first.",
  "Take the group's telegramChatId from manage_telegram_group status, then call {\"action\":\"status\",\"telegramChatId\":\"...\"} here for its existing automations.",
  "Create requires an exact firstRunAt with a UTC offset, an IANA timezone, recurrence, title, userRequest, a stable scenarioPrompt and the full minimal capabilityAllowlist for the scenario; historyWindowDays only when the run must read the group's history of that many days.",
  "Recurrence: {\"kind\":\"once\"} or {\"kind\":\"hourly\",\"interval\":1} with kind minutely, hourly, daily, monthly or yearly and interval 1-365; weekly additionally requires daysOfWeek with ISO days 1-7.",
  "Create and update wait for the owner's button; pause, resume, run_now and delete take only an id from status. Update does not change the destination group.",
  AGENT_SCHEDULE_PAUSE_NOTE,
].join(" ");

export const MANAGE_EXTERNAL_GROUP_SCHEDULE_CALL_EXAMPLES: CallExamples = {
  status: { action: "status", telegramChatId: "<telegramChatId из manage_telegram_group status>" },
  create: {
    action: "create", telegramChatId: "-1001234567890", title: "Итоги недели", userRequest: "каждую пятницу в 18:00 итоги недели",
    scenarioPrompt: "Прочитай историю группы за неделю и пришли короткие итоги: решения, открытые вопросы и договорённости.",
    firstRunAt: "2026-08-07T18:00:00+03:00", timezone: "Europe/Moscow", recurrence: { kind: "weekly", interval: 1, daysOfWeek: [5] },
    historyWindowDays: 7, capabilityAllowlist: [],
  },
  update: { action: "update", id: "<id из status>", scenarioPrompt: "<новый текст сценария>" },
  pause: { action: "pause", id: "<id из status>" },
  resume: { action: "resume", id: "<id из status>" },
  run_now: { action: "run_now", id: "<id из status>" },
  delete: { action: "delete", id: "<id из status>" },
};

export default withCallExamples(defineTool({
  // Repeating it after a crash is safe: its effect is keyed on the call id.
  replaySafe: true,
  approval: ({ toolInput }) => {
    const result = parseInput(toolInput);
    // An invalid call goes on to execution, whose own check refuses it before any change and answers
    // with an example; a denial here would read as the owner's refusal, which ends the attempt.
    if (!result.success) return "not-applicable";
    // What a group receives is decided here, and a delegated child reading untrusted pages can call
    // this tool too: a new or changed automation waits for the owner's button. Stopping, resuming,
    // running or removing an existing one does not.
    return result.data.action === "create" || result.data.action === "update" ? "user-approval" : "not-applicable";
  },
  description: TOOL_DESCRIPTION,
  inputSchema: toolSchema,
  async execute(input, ctx) {
    // Execution preserves the original AppError and cannot cross authorization on invalid input.
    const parsed = requireParsedInput(input);
    const owner = requirePrivateTelegramOwner(ctx);
    const authorization = { familyId: owner.familyId, requestedBy: owner.userId };
    if (parsed.action === "status") {
      return await externalAgentScheduleRepository.list({
        ...authorization,
        telegramChatId: parsed.telegramChatId,
      });
    }
    requirePersonTurn(ctx.session, {
      code: "AGENT_GROUP_SCHEDULE_CHANGE_NEEDS_PERSON",
      message: "Расписания групп меняются только по просьбе владельца в личном чате. Сообщите владельцу, что нужно поменять",
    });
    if (parsed.action === "create") {
      const { action: _action, ...values } = parsed;
      return await externalAgentScheduleRepository.create(authorization, {
        ...values,
        operationKey: ctx.callId,
      });
    }
    if (parsed.action === "update") {
      return await externalAgentScheduleRepository.update(authorization, parsed.id, {
        ...parsed.changes,
        operationKey: ctx.callId,
      });
    }
    if (parsed.action === "delete") {
      return { deleted: await externalAgentScheduleRepository.delete(authorization, parsed.id, ctx.callId) };
    }
    if (parsed.action === "run_now") {
      return await externalAgentScheduleRepository.runNow(authorization, parsed.id, ctx.callId);
    }
    return await externalAgentScheduleRepository.setEnabled(
      authorization,
      parsed.id,
      parsed.action === "resume",
      ctx.callId,
    );
  },
}), MANAGE_EXTERNAL_GROUP_SCHEDULE_CALL_EXAMPLES);
