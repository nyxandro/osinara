/**
 * The tool that forwards messages of the current group back into it (#652).
 *
 * Exports:
 * - `createForwardMessageTool`: dependency-injected forwarding of one or several stored messages.
 * - Default `forward_message`: production tool over Telegram `forwardMessages`.
 *
 * Key constructs:
 * - The model names records of the history; only messages of this very group are looked up, and they go
 *   only into this chat and topic, so nothing crosses from one chat into another.
 * - A forward, not a copy (owner's decision, 26.12.2026): the original comes whole, a video included,
 *   and its author stays in sight.
 * - Sent once: the tool is not replay-safe, so a call interrupted by a crash reaches the model as an
 *   unknown outcome instead of a second forward.
 */
import { defineTool, type ToolContext, type ToolDefinition } from "../../runtime/tool.js";
import { z } from "zod";

import { EMPTY_DELIVERY_MARKER } from "../../runtime/turn/step-history.js";
import { chatTimezone } from "../chat-clock/chat-timezone.js";
import { localMoment } from "../chat-clock/local-moment.js";
import { groupMessageRepository, type GroupMessage } from "../message-links/group-message-repository.js";
import { MESSAGE_NUMBER_PATTERN } from "../message-links/message-reference.js";
import { ModelFacingError } from "../model-facing-error.js";
import { forwardTelegramMessages } from "../telegram-sends/telegram-native-send.js";
import { telegramSendFailure, telegramSendInputError } from "../telegram-sends/telegram-send-errors.js";
import { recordToolDeliveryInTimeline, toolDeliveryTimelineTarget } from "../telegram-tool-delivery-timeline.js";
import { requireTelegramDeliveryTarget } from "../workspaces/workspace-context.js";

type AnyToolDefinition = ToolDefinition<any, any>;

interface ForwardMessageDependencies {
  findMessages: typeof groupMessageRepository.find;
  forward: typeof forwardTelegramMessages;
  recordTimeline: typeof recordToolDeliveryInTimeline;
}

const MAX_MESSAGES = 10;

const inputSchema = z.object({
  messages: z.array(z.string()).min(1).max(MAX_MESSAGES)
    .describe("Numbers of the messages as the history of this group shows them after #, for example [\"4415\"]; an album is several numbers in a row"),
}).strict();

const TOOL = {
  ambiguousCode: "AGENT_FORWARD_DELIVERY_AMBIGUOUS",
  failureCode: "AGENT_FORWARD_SEND_FAILED",
  name: "forward_message",
  subject: "пересланное сообщение",
} as const;

const DELIVERED_NEXT_STEP =
  `Сообщение переслано и уже видно в чате. Если больше сказать нечего, заверши ход ровно строкой ${EMPTY_DELIVERY_MARKER} без другого текста; если нужны слова, напиши только их и не пересказывай пересланное.`;

function parseNumbers(input: unknown): string[] {
  const parsed = inputSchema.safeParse(input);
  const numbers = parsed.success ? [...new Set(parsed.data.messages.map((number) => number.trim().replace(/^#/u, "")))] : [];
  if (!parsed.success || !numbers.every((number) => MESSAGE_NUMBER_PATTERN.test(number))) {
    throw telegramSendInputError({
      code: "AGENT_FORWARD_INPUT_INVALID",
      correction: `Передай messages: от 1 до ${MAX_MESSAGES} номеров сообщений этой группы, как они стоят после # в её истории, например ["4415"]. Других полей не передавай. Затем повтори вызов один раз.`,
      reason: "Номера сообщений не прошли проверку.",
    });
  }
  return numbers;
}

function authorOf(message: GroupMessage): string {
  const name = message.senderDisplayName ?? message.senderUsername ?? "участника";
  return message.senderUsername === null || message.senderUsername === name ? name : `${name} (@${message.senderUsername})`;
}

/** The forwarded message as the timeline writes a forward a person made, plus the record it repeats. */
function forwardedText(number: string, message: GroupMessage, timezone: string | null): string {
  const note = `↪ Переслано #${number} от ${authorOf(message)}, ${localMoment(new Date(message.sentAt), timezone ?? "UTC").slice(0, 10)}${timezone === null ? " UTC" : ""}`;
  const text = message.contentText?.trim();
  return text ? `${note}\n${text.split("\n").map((line) => `> ${line}`).join("\n")}` : note;
}

async function forwardMessages(
  dependencies: ForwardMessageDependencies,
  numbers: readonly string[],
  ctx: ToolContext,
): Promise<Record<string, unknown>> {
  const target = requireTelegramDeliveryTarget(ctx);
  // Resolved before the send, so a malformed context stops it instead of losing the history.
  const timelineTarget = toolDeliveryTimelineTarget(ctx);
  if (timelineTarget.groupId === null) {
    throw new ModelFacingError({
      category: "authorization",
      code: "AGENT_FORWARD_GROUP_ONLY",
      correction: "Не вызывай forward_message в личном чате. Ответь словами.",
      reason: "Пересылка работает только внутри группы.",
      retryable: false,
      sideEffectStatus: "not_started",
    });
  }
  // The day of the message as this chat counts it.
  const timezone = await chatTimezone(ctx.session.auth);
  const found = await dependencies.findMessages(timelineTarget.groupId, numbers);
  const unknown = numbers.filter((number) => !found.has(number));
  if (unknown.length > 0) {
    throw telegramSendInputError({
      code: "AGENT_FORWARD_MESSAGE_NOT_FOUND",
      correction: "Возьми номера после # из истории этой группы: message_id и номера папок с вложениями не подходят. Затем повтори вызов один раз.",
      reason: `В истории этой группы нет сообщений ${unknown.map((number) => `#${number}`).join(", ")}.`,
    });
  }
  const messages = numbers.map((number) => ({ message: found.get(number)!, number }));
  const messageIds = messages.flatMap(({ message }) => message.telegramMessageIds.map(Number)).sort((left, right) => left - right);
  const { telegramMessageIds } = await dependencies.forward({
    codes: {
      ambiguous: TOOL.ambiguousCode,
      ambiguousMessage: "Не удалось подтвердить пересылку. Проверьте чат перед повторной просьбой",
      failed: "AGENT_FORWARD_DELIVERY_FAILED",
      failedMessage: "Telegram не переслал сообщение",
    },
    messageIds,
    target,
  });
  const [first, ...rest] = telegramMessageIds;
  if (first === undefined) {
    throw new ModelFacingError({
      category: "not_found",
      code: "AGENT_FORWARD_NOTHING_SENT",
      correction: "Не повторяй вызов. Скажи, что переслать не вышло, и дай ссылку на сообщение словами [что это](#номер).",
      reason: "Telegram ничего не переслал: сообщение удалено или его нельзя пересылать.",
      retryable: false,
      sideEffectStatus: "not_started",
    });
  }
  const notForwarded = messageIds.length - telegramMessageIds.length;
  const projectionCompleted = await dependencies.recordTimeline(ctx, timelineTarget, {
    contentText: [
      ...messages.map(({ message, number }) => forwardedText(number, message, timezone)),
      // Telegram does not say which ones it left out, and the history must not claim they were sent.
      ...(notForwarded > 0 ? [`[Telegram переслал ${telegramMessageIds.length} из ${messageIds.length} сообщений, какие именно — неизвестно]`] : []),
    ].join("\n"),
    failureCode: "AGENT_FORWARD_PROJECTION_FAILED",
    telegramMessageIds: [first, ...rest],
  });
  return {
    delivered: true,
    nextStep: DELIVERED_NEXT_STEP,
    ...(notForwarded > 0 ? { notForwarded } : {}),
    projectionCompleted,
    retryable: false,
    sideEffectStatus: "completed",
  };
}

export function createForwardMessageTool(dependencies: ForwardMessageDependencies): AnyToolDefinition {
  return defineTool({
    description: [
      "Forward one or several earlier messages of this group into the chat again, as they were: with the author's name and with the whole video, file, voice message or album.",
      "Use it when someone wants to see the message itself here, for example \"перешли сюда\", \"скинь то видео\", \"покажи, что он писал\". When they only ask where or when it was, link to it in the text instead.",
      "It works only inside this group and cannot send anything into another chat.",
      "After the result follow nextStep; on an error follow correction.",
    ].join(" "),
    inputSchema,
    async execute(rawInput, ctx) {
      try {
        return await forwardMessages(dependencies, parseNumbers(rawInput), ctx);
      } catch (error) {
        throw telegramSendFailure(TOOL, error);
      }
    },
  }) as AnyToolDefinition;
}

export default createForwardMessageTool({
  findMessages: groupMessageRepository.find,
  forward: forwardTelegramMessages,
  recordTimeline: recordToolDeliveryInTimeline,
});
