/**
 * Safe model-facing Telegram group history application boundary.
 *
 * Exports:
 * - `requireTelegramGroupHistoryAuthorization`: derives group/topic only from current verified auth.
 * - `searchTelegramGroupHistory`: combines trusted scope with bounded model-selected filters, or
 *   sums up the discussions of a period when the model asks for topics (#640).
 */
import type { ToolContext } from "../runtime/tool.js";

import { AppError } from "./app-error.js";
import { chatTimezone } from "./chat-clock/chat-timezone.js";
import type { TelegramGroupHistorySearchInput } from "./group-history-search/group-history-search.js";
import { GROUP_HISTORY_TOPICS_MAX_DAYS, listGroupHistoryTopics } from "./group-history-search/group-history-topics.js";
import type { TelegramGroupJournalEntry } from "./telegram-group-journal-context.js";
import type { TelegramGroupJournalRepository } from "./telegram-group-journal-repository.js";

const DEFAULT_HISTORY_LIMIT = 25;
const DEFAULT_TOPIC_LIMIT = 15;
const TOPIC_EXCERPT_CHARACTERS = 300;
const DAY_MS = 86_400_000;

export type TelegramGroupHistoryAuthorization =
  | { familyId: null; groupId: string; groupType: "family_private" }
  | { familyId: string; groupId: string; groupType: "external" };

export function requireTelegramGroupHistoryAuthorization(
  ctx: Pick<ToolContext, "session">,
): TelegramGroupHistoryAuthorization {
  const caller = ctx.session.auth.current;
  const groupId = caller?.attributes.groupId;
  const groupType = caller?.attributes.groupType;
  const familyId = caller?.attributes.familyId;
  if (
    typeof groupId !== "string" ||
    (groupType !== "family_private" && groupType !== "external") ||
    (groupType === "external" && typeof familyId !== "string")
  ) {
    throw new AppError(
      "AGENT_GROUP_HISTORY_SCOPE_DENIED",
      "История группы доступна только внутри текущей зарегистрированной Telegram-группы",
    );
  }
  if (!caller) {
    throw new AppError(
      "AGENT_GROUP_HISTORY_SCOPE_DENIED",
      "История группы доступна только внутри текущей зарегистрированной Telegram-группы",
    );
  }
  if (groupType === "external") {
    // The validated external branch above proves the policy identity required for a live read.
    return { familyId: familyId as string, groupId, groupType };
  }
  return { familyId: null, groupId, groupType };
}

interface GroupHistoryToolInput {
  beforeSequence?: string;
  from?: string;
  limit?: number;
  participant?: string;
  query?: string;
  sequenceFrom?: string;
  sequenceTo?: string;
  threadOf?: string;
  to?: string;
  view?: "messages" | "topics";
}

// A summary reads a whole period: a filter beside it would be silently left out.
const TOPICS_FIELDS = new Set(["from", "limit", "to", "view"]);

function optionalDate(value: string | undefined): Date | null {
  if (value === undefined) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(
      "AGENT_GROUP_HISTORY_DATE_INVALID",
      "Дата для поиска по истории группы указана в неверном формате",
    );
  }
  return parsed;
}

/** Who wrote a record and what, without transport or database identifiers. */
function modelEntry(entry: TelegramGroupJournalEntry) {
  return {
    ...(entry.attachment === undefined ? {} : { attachment: entry.attachment }),
    actor: entry.actorKind === "agent_self"
      ? "[agent:self]"
      : entry.actorKind === "telegram_bot" ? "[telegram:bot]" : "[user]",
    content: entry.contentText,
    displayName: entry.senderDisplayName,
    kind: entry.messageKind,
    replyToSequence: entry.replyToSequenceId,
    sentAt: entry.sentAt,
    sequence: entry.sequenceId,
    username: entry.senderUsername,
  };
}

function excerpt(text: string | null): string | null {
  const characters = Array.from(text ?? "");
  return characters.length <= TOPIC_EXCERPT_CHARACTERS ? text : `${characters.slice(0, TOPIC_EXCERPT_CHARACTERS).join("")}…`;
}

async function groupHistoryTopics(
  groupId: string, input: GroupHistoryToolInput, readTopics: typeof listGroupHistoryTopics, timezone: string | null,
) {
  const from = optionalDate(input.from);
  const to = optionalDate(input.to);
  const extra = Object.keys(input).filter((field) => !TOPICS_FIELDS.has(field));
  if (from === null || to === null || from >= to || to.getTime() - from.getTime() > GROUP_HISTORY_TOPICS_MAX_DAYS * DAY_MS || extra.length > 0) {
    throw new AppError(
      "AGENT_GROUP_HISTORY_TOPICS_INPUT_INVALID",
      `Для view "topics" нужны from и to, from раньше to, период до ${GROUP_HISTORY_TOPICS_MAX_DAYS} дней` +
      `${extra.length === 0 ? "" : `, и без полей ${extra.join(", ")}`}`,
    );
  }
  const { days, messages, topics } = await readTopics({ from, groupId, limit: input.limit ?? DEFAULT_TOPIC_LIMIT, timezone, to });
  return {
    days,
    daysTimezone: timezone ?? "UTC",
    messages,
    topics: topics.map(({ lastAt, messages: size, participants, start }) => ({
      lastAt, messages: size, participants, start: { ...modelEntry(start), content: excerpt(start.contentText) },
    })),
  };
}

export async function searchTelegramGroupHistory(
  repository: Pick<TelegramGroupJournalRepository, "search">,
  input: GroupHistoryToolInput,
  ctx: Pick<ToolContext, "session">,
  readTopics: typeof listGroupHistoryTopics = listGroupHistoryTopics,
) {
  const authorization = requireTelegramGroupHistoryAuthorization(ctx);
  if (input.view === "topics") {
    return await groupHistoryTopics(authorization.groupId, input, readTopics, await chatTimezone(ctx.session.auth));
  }
  const query: TelegramGroupHistorySearchInput = {
    allTopics: true,
    anchorEntryId: null,
    beforeSequence: input.beforeSequence ?? null,
    from: optionalDate(input.from),
    groupId: authorization.groupId,
    limit: input.limit ?? DEFAULT_HISTORY_LIMIT,
    messageThreadId: null,
    participant: input.participant ?? null,
    query: input.query ?? null,
    sequenceFrom: input.sequenceFrom ?? null,
    sequenceTo: input.sequenceTo ?? null,
    threadOf: input.threadOf ?? null,
    to: optionalDate(input.to),
  };
  const result = await repository.search(query);
  // Transport and database identifiers stay behind the tool boundary; sequence IDs are the only
  // model-visible addressing scheme.
  return {
    entries: result.entries.map(modelEntry),
    nextBeforeSequence: result.nextBeforeSequence,
    ...(result.threadRoot === undefined ? {} : { threadRoot: result.threadRoot }),
    total: result.total,
  };
}
