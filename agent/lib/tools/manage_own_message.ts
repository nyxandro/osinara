/**
 * The tool that corrects or deletes a message the agent sent to this chat (#641).
 *
 * Exports:
 * - `ManageOwnMessageDependencies`, `createManageOwnMessageTool`: dependency-injected tool.
 * - Default `manage_own_message`: production tool over Telegram `editMessageText` and `deleteMessage`.
 *
 * Key constructs:
 * - A corrected text takes the road of an answer: the same check, files, links to messages and markup.
 *   The history keeps what the model wrote, record numbers of links included.
 * - One answer may be several Telegram messages. A correction keeps their number, so no part is left
 *   behind with old words and none appears out of its place in the chat.
 * - Buttons that wait for a press stay under the corrected message with their own markup. The caption of
 *   a choice already made goes away with the old words; its link and copy buttons stay.
 * - Telegram notifies nobody of an edit, so in an external group only the person a message answered and the
 *   family may have it changed: a stranger could otherwise quietly move the time in somebody's announcement.
 * - Not replay-safe: after a crash "last" would name another message, so the model learns that the outcome is
 *   unknown. Repeating an edit is harmless, repeating a deletion by "last" is not.
 */
import { z } from "zod";

import { defineTool, type ToolContext, type ToolDefinition } from "../../runtime/tool.js";
import { flatActionInput } from "../../runtime/tools/flat-action-input.js";
import { EMPTY_DELIVERY_MARKER } from "../../runtime/turn/step-history.js";
import { presentTelegramAnswer } from "../answer-files/answer-file-delivery.js";
import { answerWorkspaceAuthorization, checkTelegramAnswer, prepareTelegramAnswerFiles } from "../answer-files/telegram-answer-files.js";
import { AppError, isAppError } from "../app-error.js";
import { withGroupMessageLinks } from "../message-links/answer-messages.js";
import { MESSAGE_NUMBER_PATTERN } from "../message-links/message-reference.js";
import { ModelFacingError } from "../model-facing-error.js";
import { ownMessageRepository, type OwnMessage, type OwnMessageChoice } from "../own-messages/own-message-repository.js";
import { ownMessageTelegram } from "../own-messages/own-message-telegram.js";
import { hasAnswerButtons, withoutAnswerButtons, type ReplyButtonRows } from "../reply-buttons/reply-button-contract.js";
import { replyButtonMarkup } from "../reply-buttons/reply-button-markup.js";
import { replyButtonRepository, type ReplyButtonSet } from "../reply-buttons/reply-button-repository.js";
import { stripTelegramAsideDirectives } from "../telegram-authored-split.js";
import { formatTelegramFinalPresentation } from "../telegram-final-presentation.js";
import { telegramOutputWithoutMemoryDirective } from "../telegram-progress.js";
import { fitsTelegramRichMessage } from "../telegram-rich-markdown.js";
import { requireTelegramDeliveryTarget } from "../workspaces/workspace-context.js";

type AnyToolDefinition = ToolDefinition<any, any>;

export interface ManageOwnMessageDependencies {
  readonly buttons: Pick<typeof replyButtonRepository, "dismissForMessage" | "findForMessage" | "replaceMessage">;
  /** What is wrong with a new text, as the check of an answer tells it, or undefined. */
  check(ctx: ToolContext, text: string): Promise<string | undefined>;
  readonly messages: typeof ownMessageRepository;
  readonly telegram: typeof ownMessageTelegram;
}

const TEXT_MAX_LENGTH = 30_000;
const PREVIOUS_TEXT_MAX_CHARACTERS = 4_000;

const message = z.string().trim().min(1).max(20)
  .describe("Which message: its number after # in the history, for example \"4966\"; \"last\" for the last one you sent to this chat; \"replied\" for the one the person's current message answers");

const inputSchema = flatActionInput(z.discriminatedUnion("action", [
  z.object({
    action: z.literal("edit"),
    message,
    text: z.string().max(TEXT_MAX_LENGTH).refine((text) => text.trim() !== "")
      .describe("The whole message as it must read now, not only the corrected place; markup, files and links as in an answer"),
  }).strict(),
  z.object({ action: z.literal("delete"), message }).strict(),
]));

type Input = { readonly action: "delete"; readonly which: OwnMessageChoice } |
  { readonly action: "edit"; readonly text: string; readonly which: OwnMessageChoice };

const EDITED_NEXT_STEP =
  `Сообщение уже исправлено, но уведомления об этом люди не получили. Если изменилось важное, скажи об этом одной короткой фразой и не повторяй весь текст. Если говорить нечего, заверши ход ровно строкой ${EMPTY_DELIVERY_MARKER}.`;
const DELETED_NEXT_STEP =
  `Сообщение удалено и из чата пропало. Не пересказывай его. Если говорить нечего, заверши ход ровно строкой ${EMPTY_DELIVERY_MARKER}.`;

function correctable(code: string, reason: string, correction: string): ModelFacingError {
  return new ModelFacingError({ category: "input", code, correction, reason, retryable: true, sideEffectStatus: "not_started" });
}

function refusal(code: string, reason: string, correction: string): ModelFacingError {
  return new ModelFacingError({ category: "authorization", code, correction, reason, retryable: false, sideEffectStatus: "not_started" });
}

function choiceOf(value: string): OwnMessageChoice | null {
  const named = value.trim().toLowerCase().replace(/^#/u, "");
  if (named === "last" || named === "replied") return { kind: named };
  return MESSAGE_NUMBER_PATTERN.test(named) ? { kind: "number", number: named } : null;
}

function parseInput(raw: unknown): Input {
  const parsed = inputSchema.safeParse(raw);
  const which = parsed.success ? choiceOf(parsed.data.message) : null;
  if (!parsed.success || which === null) {
    throw correctable(
      "AGENT_OWN_MESSAGE_INPUT_INVALID",
      "Параметры не прошли проверку.",
      "Для edit передай message и text, для delete только message. message — номер сообщения после # из истории, \"last\" или \"replied\". text — сообщение целиком, до 30000 знаков. Затем повтори вызов один раз.",
    );
  }
  return parsed.data.action === "edit" ? { action: "edit", text: parsed.data.text, which } : { action: "delete", which };
}

function attribute(ctx: ToolContext, name: string): string | null {
  const value = ctx.session.auth.current?.attributes[name];
  return typeof value === "string" && value !== "" ? value : null;
}

/** The message to change, or the reason why it is not the asker's to change. */
async function changeableMessage(dependencies: ManageOwnMessageDependencies, input: Input, ctx: ToolContext, chatId: string): Promise<OwnMessage> {
  const conversationId = attribute(ctx, "telegramConversationId");
  if (conversationId === null) {
    throw new AppError("AGENT_OWN_MESSAGE_CONTEXT_INVALID", "Не удалось определить чат, в котором нужно изменить сообщение");
  }
  const found = await dependencies.messages.find({
    conversationId,
    currentEntryId: attribute(ctx, "telegramTimelineEntryId"),
    forumTopicId: attribute(ctx, "telegramForumTopicId"),
    telegramChatId: chatId,
    which: input.which,
  });
  if (found === null) {
    throw correctable(
      "AGENT_OWN_MESSAGE_NOT_FOUND",
      "Такого сообщения в истории этого чата нет, или его уже удалили.",
      "Проверь номер по истории чата: message_id не подходит. Если нужного сообщения не видно, скажи об этом и попроси ответить на него реплаем.",
    );
  }
  if (!found.own) {
    throw refusal("AGENT_OWN_MESSAGE_NOT_YOURS", "Это сообщение написал не ты.", "Не повторяй вызов. Скажи, что менять и удалять можешь только свои сообщения.");
  }
  if (attribute(ctx, "groupType") === "external" && attribute(ctx, "role") === "external") {
    const asker = attribute(ctx, "telegramUserId");
    if (asker === null || found.addresseeTelegramUserId !== asker) {
      throw refusal(
        "AGENT_OWN_MESSAGE_NOT_FOR_YOU",
        "Это сообщение было ответом другому человеку или написано для всех.",
        "Не повторяй вызов. Скажи, что изменить или удалить его может попросить тот, кому оно адресовано, или владелец агента. Если в нём ошибка, напиши поправку новым сообщением.",
      );
    }
  }
  // Of a scenario's private message only the first part is known: one laid out in several cannot be changed whole.
  if (found.record.kind === "proactive" && formatTelegramFinalPresentation(found.contentText).length > 1) {
    throw refusal("AGENT_OWN_MESSAGE_PARTS_UNKNOWN", "Это длинное сообщение ушло несколькими частями, целиком его не изменить.", "Не повторяй вызов. Скажи об этом коротко.");
  }
  return found;
}

/** The markup that goes under the last message: the buttons it already has, or link and copy buttons of the new text. */
function buttonMarkup(set: ReplyButtonSet | null, written: ReplyButtonRows | null): string | null {
  if (set?.status === "active") return replyButtonMarkup(set.buttons, set.token);
  const rows = set === null ? written ?? [] : withoutAnswerButtons(set.buttons);
  return rows.length === 0 ? null : replyButtonMarkup(rows);
}

function partlyChanged(parts: number, cause: unknown): ModelFacingError {
  const failure = new ModelFacingError({
    category: "dependency",
    code: "AGENT_OWN_MESSAGE_PARTLY_CHANGED",
    correction: "Повтори этот же вызов один раз с тем же text. Если снова не выйдет, скажи, что исправлена только часть сообщения.",
    reason: `Исправлена только часть сообщения: ${parts}.`,
    retryable: true,
    sideEffectStatus: "unknown",
  });
  failure.cause = cause;
  return failure;
}

/** The chat already shows the change: a failure to write it down is logged, never told as a failed change. */
async function recorded(ctx: ToolContext, work: () => Promise<void>): Promise<boolean> {
  try {
    await work();
    return true;
  } catch (error) {
    console.error(JSON.stringify({
      code: "AGENT_OWN_MESSAGE_PROJECTION_FAILED", error: error instanceof Error ? error.message : String(error), turnId: ctx.session.turn.id,
    }));
    return false;
  }
}

async function editMessage(dependencies: ManageOwnMessageDependencies, input: Input & { action: "edit" }, ctx: ToolContext) {
  const { chatId } = requireTelegramDeliveryTarget(ctx);
  const found = await changeableMessage(dependencies, input, ctx, chatId);
  const { output } = telegramOutputWithoutMemoryDirective({ finishReason: "stop", message: input.text });
  if (output?.kind !== "message") {
    throw correctable("AGENT_OWN_MESSAGE_TEXT_INVALID", "В новом тексте нет слов для людей.", "Передай в text сообщение целиком. Чтобы убрать сообщение, вызови delete.");
  }
  const written = output.replyButtons?.rows ?? null;
  if (written !== null && hasAnswerButtons(written)) {
    throw correctable(
      "AGENT_OWN_MESSAGE_BUTTONS_UNSUPPORTED",
      "Правкой нельзя добавить кнопки-ответы.",
      "Убери кнопки-ответы из text и повтори вызов один раз: кнопки, которые уже ждут нажатия, останутся сами. Новые кнопки присылают новым сообщением.",
    );
  }
  const notice = await dependencies.check(ctx, input.text);
  if (notice !== undefined) {
    throw correctable("AGENT_OWN_MESSAGE_TEXT_INVALID", "В новом тексте есть ошибка, сообщение не изменено.", `Исправь text и повтори вызов один раз. ${notice}`);
  }

  const lastId = found.telegramMessageIds.at(-1)!;
  const set = await dependencies.buttons.findForMessage(chatId, lastId);
  const buttons = buttonMarkup(set, written);
  const prepared = await prepareTelegramAnswerFiles({
    agentTurnId: ctx.session.turn.id,
    markdown: await withGroupMessageLinks({
      groupId: attribute(ctx, "groupId"), markdown: output.message, telegramChatId: chatId, turnId: ctx.session.turn.id,
    }),
    workspace: () => answerWorkspaceAuthorization(ctx.session),
  });
  const chunks = presentTelegramAnswer(prepared, { replyButtons: buttons !== null });
  if (chunks.length !== found.telegramMessageIds.length) {
    throw correctable(
      "AGENT_OWN_MESSAGE_PARTS_MISMATCH",
      `Сообщение ушло частями: их ${found.telegramMessageIds.length}, а новый текст даёт ${chunks.length}.`,
      `Раздели text на ${found.telegramMessageIds.length} ч. строкой [[split]] там же, где части были в чате, и повтори вызов один раз. Если частей должно стать другое число, удали сообщение и ответь заново.`,
    );
  }
  const last = chunks.at(-1)!;
  if (buttons !== null && !fitsTelegramRichMessage(`${last.text}\n\n${buttons}`)) {
    throw correctable("AGENT_OWN_MESSAGE_TEXT_INVALID", "С кнопками новый текст не помещается в одно сообщение.", "Сократи text и повтори вызов один раз.");
  }

  let media: Awaited<ReturnType<typeof ownMessageTelegram.edit>>["media"] = [];
  for (const [index, chunk] of chunks.entries()) {
    const text = chunk === last && buttons !== null ? `${chunk.text}\n\n${buttons}` : chunk.text;
    try {
      ({ media } = await dependencies.telegram.edit({
        chatId, chunk: { format: chunk.format, media: chunk.media, text }, messageId: found.telegramMessageIds[index]!,
      }));
    } catch (error) {
      throw index === 0 ? error : partlyChanged(index, error);
    }
  }
  const projectionCompleted = await recorded(ctx, async () => {
    if (set !== null) await dependencies.buttons.replaceMessage(set.id, last.text, media);
    await dependencies.messages.recordEdit(found.record, stripTelegramAsideDirectives(output.message));
  });
  console.info(JSON.stringify({ code: "AGENT_OWN_MESSAGE_CHANGED", change: "edit", parts: chunks.length, turnId: ctx.session.turn.id }));
  const previous = Array.from(found.contentText);
  return {
    changed: "edited",
    ...(found.number === null ? {} : { message: `#${found.number}` }),
    nextStep: EDITED_NEXT_STEP,
    // If the wrong message was named, this is what it must read again.
    projectionCompleted,
    previousText: previous.length <= PREVIOUS_TEXT_MAX_CHARACTERS ? found.contentText : `${previous.slice(0, PREVIOUS_TEXT_MAX_CHARACTERS).join("")}…`,
  };
}

async function deleteMessage(dependencies: ManageOwnMessageDependencies, input: Input, ctx: ToolContext) {
  const { chatId } = requireTelegramDeliveryTarget(ctx);
  const found = await changeableMessage(dependencies, input, ctx, chatId);
  await dependencies.telegram.delete({ chatId, messageIds: found.telegramMessageIds });
  const projectionCompleted = await recorded(ctx, async () => {
    await dependencies.buttons.dismissForMessage(chatId, found.telegramMessageIds.at(-1)!);
    await dependencies.messages.recordDeletion(found.record);
  });
  console.info(JSON.stringify({ code: "AGENT_OWN_MESSAGE_CHANGED", change: "delete", parts: found.telegramMessageIds.length, turnId: ctx.session.turn.id }));
  return { changed: "deleted", ...(found.number === null ? {} : { message: `#${found.number}` }), nextStep: DELETED_NEXT_STEP, projectionCompleted };
}

const CORRECTIONS: Readonly<Record<string, string>> = {
  AGENT_OWN_MESSAGE_GONE: "Не повторяй вызов. Сообщения в чате уже нет: если нужно, напиши новое.",
  AGENT_OWN_MESSAGE_NOT_TEXT: "Не повторяй вызов. Это не текстовое сообщение: его можно только удалить и прислать новое.",
  AGENT_OWN_MESSAGE_TOO_OLD: "Не повторяй вызов. Скажи, что Telegram даёт удалять сообщения только первые 48 часов, и предложи исправить текст.",
};

function changeFailure(error: unknown, action: Input["action"]): ModelFacingError {
  if (error instanceof ModelFacingError) return error;
  const known = isAppError(error);
  const code = known ? error.code : "AGENT_OWN_MESSAGE_CHANGE_FAILED";
  if (!known) console.error(JSON.stringify({ code, error: error instanceof Error ? error.message : String(error) }));
  const unconfirmed = code === "AGENT_OWN_MESSAGE_UNCONFIRMED" || !known;
  // The same edit twice leaves the same message; a second deletion could take another one.
  const repeatable = unconfirmed && known && action === "edit";
  const failure = new ModelFacingError({
    category: "dependency",
    code,
    correction: CORRECTIONS[code] ?? (repeatable
      ? "Повтори этот же вызов один раз с номером сообщения. Если снова не выйдет, скажи, что исправить не получилось."
      : unconfirmed
        ? "Не повторяй вызов: сообщение могло измениться. Скажи коротко, что подтверждения нет, и попроси посмотреть в чат."
        : "Не повторяй вызов в этом ходе. Скажи коротко, что изменить сообщение не получилось."),
    reason: known ? error.message.replace(new RegExp(`^${code}:\\s*`, "u"), "") : "Внутренняя ошибка при изменении сообщения.",
    retryable: repeatable,
    sideEffectStatus: unconfirmed ? "unknown" : "not_started",
  });
  failure.cause = error;
  return failure;
}

export function createManageOwnMessageTool(dependencies: ManageOwnMessageDependencies): AnyToolDefinition {
  return defineTool({
    description: [
      "Correct (edit) or remove (delete) a message you sent to this chat earlier.",
      "Use edit when a person points out a mistake in it, asks to change or add something in it (a list, a plan, an announcement), or when you notice your own mistake: one right message is better than a wrong one and a correction under it. text is the whole message as it must read now.",
      "Use delete only when asked to remove your message; Telegram allows it for 48 hours.",
      "Only your own text messages: a GIF, a voice message, a place, a poll or a forwarded message can only be deleted. Buttons that wait for a press stay by themselves.",
      "After the result follow nextStep; on an error follow correction.",
    ].join(" "),
    inputSchema,
    async execute(rawInput, ctx) {
      const input = parseInput(rawInput);
      try {
        return input.action === "edit" ? await editMessage(dependencies, input, ctx) : await deleteMessage(dependencies, input, ctx);
      } catch (error) {
        throw changeFailure(error, input.action);
      }
    },
  }) as AnyToolDefinition;
}

export default createManageOwnMessageTool({
  buttons: replyButtonRepository,
  check: async (ctx, text) => await checkTelegramAnswer({
    channel: { kind: "telegram" }, session: ctx.session, text, timesReturned: 0,
  } as Parameters<typeof checkTelegramAnswer>[0]),
  messages: ownMessageRepository,
  telegram: ownMessageTelegram,
});
