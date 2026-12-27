/**
 * The tool for separate topics of a person's private chat (#644).
 *
 * Exports:
 * - `createManageChatTopicsTool`: the tool over an injectable service.
 * - Default `manage_chat_topics`: the production tool.
 *
 * Key constructs:
 * - Only in the person's own chat and only in a turn they started: topics appear at their request, and a letter or a page
 *   that woke a turn must not rearrange the chat.
 * - Deleting a topic takes its messages with it, so it is confirmed with a card. The card shows the title of the call, and
 *   the title must be the topic's own, or one topic would be shown and another deleted.
 */
import { z } from "zod";

import { defineTool, type ToolContext, type ToolDefinition } from "../../runtime/tool.js";
import { flatActionInput } from "../../runtime/tools/flat-action-input.js";
import { AppError, isAppError } from "../app-error.js";
import { requirePrivateTelegramMember } from "../family-context.js";
import { ModelFacingError } from "../model-facing-error.js";
import type { PrivateTopic, PrivateTopicChat } from "../private-topics/private-topic-repository.js";
import { privateTopicService, type PrivateTopicsOverview } from "../private-topics/private-topic-service.js";
import { privateTopicLink } from "../private-topics/private-topic-telegram.js";
import { requirePersonTurn } from "../unattended-change.js";
import { requireTelegramDeliveryTarget } from "../workspaces/workspace-context.js";

type AnyToolDefinition = ToolDefinition<any, any>;
type Service = typeof privateTopicService;

const TITLE_MAX_LENGTH = 64;
const BRIEF_MAX_LENGTH = 2_000;
const COMMON_CHAT = "common";
const SCHEDULES_MAX = 20;

const title = z.string().trim().min(1).max(TITLE_MAX_LENGTH).regex(/^[^\n\r]+$/u);
const topicId = z.uuid().describe("topicId from list");

const inputSchema = flatActionInput(z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("on") }).strict(),
  z.object({ action: z.literal("off") }).strict(),
  z.object({
    action: z.literal("create"),
    title: title.describe("The title of the topic's tab, one to three words: «Ремонт», «Сводки»"),
    brief: z.string().trim().min(1).max(BRIEF_MAX_LENGTH).optional()
      .describe("What the topic is about and what has been settled already. Its conversation starts empty and sees only this, so carry over what matters from here"),
  }).strict(),
  z.object({ action: z.literal("rename"), topicId, title: title.describe("The title of the topic's tab, one to three words: «Ремонт», «Сводки»") }).strict(),
  z.object({
    action: z.literal("place"),
    scheduleIds: z.array(z.uuid()).min(1).max(SCHEDULES_MAX).describe("ids of scenarios from schedules of list"),
    to: z.union([z.uuid(), z.literal(COMMON_CHAT)]).describe("topicId from list, or \"common\" for the common chat"),
  }).strict(),
  z.object({ action: z.literal("delete"), topicId, title: title.describe("The title of the topic's tab, one to three words: «Ремонт», «Сводки»") }).strict(),
]));

type Input = z.output<typeof inputSchema>;

function parseInput(raw: unknown): Input {
  const parsed = inputSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new ModelFacingError({
    category: "input",
    code: "AGENT_CHAT_TOPICS_INPUT_INVALID",
    correction: "Исправьте вызов по образцу своего действия и повторите один раз: {\"action\":\"create\",\"title\":\"Ремонт\",\"brief\":\"Плитка выбрана, ищем мастера\"}; {\"action\":\"place\",\"scheduleIds\":[\"<id из list>\"],\"to\":\"<topicId из list>\"}; {\"action\":\"delete\",\"topicId\":\"<topicId из list>\",\"title\":\"Ремонт\"}.",
    reason: `Параметры не прошли проверку: ${parsed.error.issues.map((issue) => issue.path.join(".") || "action").join(", ")}.`,
    retryable: true,
    sideEffectStatus: "not_started",
  });
}

function chatOf(ctx: Pick<ToolContext, "session">): PrivateTopicChat {
  const member = requirePrivateTelegramMember(ctx);
  return { familyId: member.familyId, telegramChatId: requireTelegramDeliveryTarget(ctx as ToolContext).chatId, userId: member.userId };
}

function shownTopic(topic: PrivateTopic) {
  return { brief: topic.brief, link: privateTopicLink(topic.messageThreadId), title: topic.title, topicId: topic.id };
}

function shown(overview: PrivateTopicsOverview) {
  return {
    enabled: overview.enabled,
    schedules: overview.schedules.map(({ id, kind, status, title: name, topicId: place }) => ({ id, kind, place: place ?? COMMON_CHAT, status, title: name })),
    topics: overview.topics.map(shownTopic),
  };
}

export function createManageChatTopicsTool(service: Service): AnyToolDefinition {
  return defineTool({
    approval: async ({ session, toolInput }) => {
      let input: Input;
      try {
        input = parseInput(toolInput);
      } catch (error) {
        // An invalid call goes on to execution, whose own check refuses it with an example.
        if (isAppError(error)) return "not-applicable";
        throw error;
      }
      if (input.action !== "delete") return "not-applicable";
      const { topics } = await service.overview(chatOf({ session } as ToolContext).telegramChatId);
      const named = topics.find((topic) => topic.id === input.topicId);
      return named?.title === input.title
        ? "user-approval"
        : { reason: "Темы с таким topicId и названием в этом чате нет. Возьмите topicId и title из list", type: "denied" };
    },
    description: [
      "Separate topics of the person's private chat: each is a tab with a conversation of its own, while memory, files, notes and reminders stay common to the whole chat. Reminders always come to the common chat.",
      "Call it only when the person asks for it: to make a topic, to put a scenario into one, to turn topics on or off. Never offer topics yourself and never make one because a matter looks long.",
      "create makes a topic and turns topics on when they are off; on brings the former topics back, and scenarios to them. Then give the person the link of the topic as [title](link): the conversation goes on when they write there, and you cannot write there from here.",
      "place moves scenarios (kind scenario) between a topic and the common chat; a wakeup stays in the conversation it was set in.",
      "off sends everything to the common chat again and deletes nothing. delete removes a topic with all its messages for good and asks for confirmation; use it only when the person wants the messages gone.",
      "Telegram's tab «Все» shows the messages of all topics together: say so if the person expects a topic's messages to disappear from there.",
    ].join(" "),
    inputSchema,
    async execute(rawInput, ctx) {
      requirePersonTurn(ctx.session, {
        code: "AGENT_CHAT_TOPICS_NEED_PERSON",
        message: "Темы чата меняются только по просьбе человека в его сообщении",
      });
      const input = parseInput(rawInput);
      const chat = chatOf(ctx);
      switch (input.action) {
        case "list": return shown(await service.overview(chat.telegramChatId));
        case "on": {
          await service.turnOn(chat);
          const overview = await service.overview(chat.telegramChatId);
          return {
            ...shown(overview),
            nextStep: overview.topics.length === 0
              ? "Темы включены, но пока ни одной нет, и в чате ничего не изменилось. Спроси, какую завести."
              : "Темы снова на месте, их сценарии опять пишут в них. Скажи об этом коротко.",
          };
        }
        case "off": {
          const { tabsStay } = await service.turnOff(chat);
          return {
            enabled: false,
            nextStep: tabsStay
              ? "Всё новое пойдёт в общий чат. Вкладки прежних тем останутся видны: Telegram включает темы всему боту сразу, а они нужны ещё кому-то. Переписка цела. Скажи об этом и предложи удалить темы, если вкладки мешают."
              : "Вкладки пропали, всё новое пойдёт в общий чат, переписка тем цела и вернётся вместе с ними. Скажи об этом коротко.",
          };
        }
        case "create": {
          const { created, topic } = await service.create(chat, { brief: input.brief ?? null, title: input.title });
          return {
            created, ...shownTopic(topic),
            nextStep: created ? "Дай ссылку на тему: разговор в ней начнётся, когда человек напишет туда." : "Такая тема уже есть, новая не создана. Дай ссылку на неё.",
          };
        }
        case "rename": return { renamed: true, ...shownTopic(await service.rename(chat, input.topicId, input.title)) };
        case "place": {
          const placed = await service.place(chat, input.scheduleIds, input.to === COMMON_CHAT ? null : input.to);
          return { placed: placed.map(({ id, title: name, topicId: place }) => ({ id, place: place ?? COMMON_CHAT, title: name })) };
        }
        case "delete": {
          const { title: gone } = await service.delete(chat, input.topicId, input.title);
          return { deleted: gone, nextStep: "Тема удалена вместе с сообщениями, её сценарии теперь пишут в общий чат." };
        }
        default: throw new AppError("AGENT_CHAT_TOPICS_INPUT_INVALID", "Неизвестное действие с темами");
      }
    },
  }) as AnyToolDefinition;
}

export default createManageChatTopicsTool(privateTopicService);
