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
 * - Asked to answer somebody, the production model now and then wrote the answer over an old message. The words of the
 *   description did not end that, so a text that is no correction of the message is refused.
 * - A deletion cannot be undone, so a message named by number goes only when it begins with the words the model gives
 *   for it (`own-messages/own-message-beginning.ts`). A person's Telegram reply names the message by itself, and may
 *   stand under a later part of a long answer, so its words are not compared.
 * - Buttons that wait for a press stay under the corrected message with their own markup. The caption of
 *   a choice already made goes away with the old words; its link and copy buttons stay. A copy button never
 *   outlives the words it copies. Buttons dismissed while the edit was on its way get their caption back.
 * - Telegram notifies nobody of an edit, so in an external group only the person a message answered and the
 *   family may have it changed: a stranger could otherwise quietly move the time in somebody's announcement.
 * - Not replay-safe: after a crash "last" would name another message, so the model learns that the outcome is
 *   unknown. An edit is repeated once here, on the very messages it was sent to, because the same edit leaves
 *   the same message; the model is never asked to repeat a call whose outcome is unknown.
 */
import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import { defineTool, type ToolContext, type ToolDefinition } from "../../runtime/tool.js";
import { flatActionInput } from "../../runtime/tools/flat-action-input.js";
import { containsEmptyDeliveryMarker, EMPTY_DELIVERY_MARKER } from "../../runtime/turn/step-history.js";
import { presentTelegramAnswer } from "../answer-files/answer-file-delivery.js";
import { answerWorkspaceAuthorization, checkTelegramCorrection, prepareTelegramAnswerFiles } from "../answer-files/telegram-answer-files.js";
import { AppError, isAppError } from "../app-error.js";
import { withGroupMessageLinks } from "../message-links/answer-messages.js";
import { MESSAGE_NUMBER_PATTERN } from "../message-links/message-reference.js";
import { ModelFacingError } from "../model-facing-error.js";
import { beginsWith, otherMessageRefusal, severalMessagesRefusal } from "../own-messages/own-message-beginning.js";
import { ownMessageRepository, type OwnMessage, type OwnMessageChoice } from "../own-messages/own-message-repository.js";
import { ownMessageTelegram } from "../own-messages/own-message-telegram.js";
import {
  DISMISSED_REPLY_CAPTION,
  hasAnswerButtons,
  withoutAnswerButtons,
  type ReplyButton,
  type ReplyButtonRows,
} from "../reply-buttons/reply-button-contract.js";
import { replyButtonMarkup } from "../reply-buttons/reply-button-markup.js";
import { replyButtonRepository, type ReplyButtonSet } from "../reply-buttons/reply-button-repository.js";
import { replyButtonTelegram } from "../reply-buttons/reply-button-telegram.js";
import { stripTelegramAsideDirectives } from "../telegram-authored-split.js";
import { formatTelegramFinalPresentation } from "../telegram-final-presentation.js";
import { telegramOutputWithoutMemoryDirective } from "../telegram-progress.js";
import { fitsTelegramRichMessage } from "../telegram-rich-markdown.js";
import { requirePersonTurn } from "../unattended-change.js";
import { requireTelegramDeliveryTarget } from "../workspaces/workspace-context.js";

type AnyToolDefinition = ToolDefinition<any, any>;

export interface ManageOwnMessageDependencies {
  readonly buttons: Pick<typeof replyButtonRepository, "dismissForMessage" | "findForMessage" | "replaceMessage"> & {
    /** Writes under the message that nothing was chosen, in place of its buttons. */
    settle(set: ReplyButtonSet): Promise<void>;
  };
  /** What is wrong with a new text, as the check of an answer tells it, or undefined. */
  check(ctx: ToolContext, text: string): Promise<string | undefined>;
  readonly messages: typeof ownMessageRepository;
  /** The wait before an edit with an unknown outcome is repeated. */
  pause(): Promise<void>;
  readonly telegram: typeof ownMessageTelegram;
}

const TEXT_MAX_LENGTH = 30_000;
const BEGINNING_MAX_LENGTH = 300;
const PREVIOUS_TEXT_MAX_CHARACTERS = 4_000;
const UNCONFIRMED_EDIT_PAUSE_MS = 2_000;
const STEM_CHARACTERS = 4;
const COMPARED_MIN_WORDS = 5;
/** The line that chooses the message an answer stands under (`message-links/`): an edit has a place already. */
const REPLY_PLACE_PATTERN = /\[\[reply:/iu;

const message = z.string().trim().min(1).max(20)
  .describe("Which of your messages: its number after # in the history, for example \"4966\"; \"last\" for the last one you sent to this chat; \"pointed\" for the one the person points at, when the message that started this turn is a Telegram reply to it");

const inputSchema = flatActionInput(z.discriminatedUnion("action", [
  z.object({
    action: z.literal("edit"),
    message,
    text: z.string().max(TEXT_MAX_LENGTH).refine((text) => text.trim() !== "")
      .describe("The whole message as it must read now, not only the corrected place; markup, files and links as in an answer"),
  }).strict(),
  z.object({
    action: z.literal("delete"),
    message,
    startsWith: z.string().trim().min(1).max(BEGINNING_MAX_LENGTH).optional()
      .describe("The first five to ten words of the message to delete, copied as they stand in it. Required with a number and useful with \"last\"; with \"pointed\" leave it out"),
  }).strict(),
]));

type Input = { readonly action: "delete"; readonly beginning: string | null; readonly which: OwnMessageChoice } |
  { readonly action: "edit"; readonly text: string; readonly which: OwnMessageChoice };

const EDITED_NEXT_STEP =
  `Сообщение уже исправлено, но уведомления об этом люди не получили. Если изменилось важное, скажи об этом одной короткой фразой и не повторяй весь текст. Если говорить нечего или человек просил ничего не присылать, заверши ход ровно строкой ${EMPTY_DELIVERY_MARKER}.`;
const ALREADY_GONE_NEXT_STEP =
  "Этого сообщения в чате уже не было: его удалил кто-то раньше. Если человек имел в виду другое сообщение, найди его номер в истории; иначе скажи коротко, что сообщения уже нет.";
const DELETED_NEXT_STEP =
  `Сообщение удалено и из чата пропало. Не пересказывай его. Если удалено не то, его прежний текст в previousText. Если говорить нечего, заверши ход ровно строкой ${EMPTY_DELIVERY_MARKER}.`;

function correctable(code: string, reason: string, correction: string): ModelFacingError {
  return new ModelFacingError({ category: "input", code, correction, reason, retryable: true, sideEffectStatus: "not_started" });
}

function refusal(code: string, reason: string, correction: string): ModelFacingError {
  return new ModelFacingError({ category: "authorization", code, correction, reason, retryable: false, sideEffectStatus: "not_started" });
}

function choiceOf(value: string): OwnMessageChoice | null {
  const named = value.trim().toLowerCase().replace(/^#/u, "");
  if (named === "last") return { kind: named };
  // Not "replied" for the model: asked to answer somebody, it took the word for a way to reply and rewrote an old message.
  if (named === "pointed") return { kind: "replied" };
  return MESSAGE_NUMBER_PATTERN.test(named) ? { kind: "number", number: named } : null;
}

function parseInput(raw: unknown): Input {
  const parsed = inputSchema.safeParse(raw);
  const which = parsed.success ? choiceOf(parsed.data.message) : null;
  const beginning = parsed.success && parsed.data.action === "delete" ? parsed.data.startsWith ?? null : null;
  if (!parsed.success || which === null || (parsed.data.action === "delete" && which.kind === "number" && beginning === null)) {
    throw correctable(
      "AGENT_OWN_MESSAGE_INPUT_INVALID",
      "Параметры не прошли проверку.",
      "Для edit передай message и text, для delete — message и, если это номер, startsWith: первые слова удаляемого сообщения. message — номер сообщения после # из истории, \"last\" или \"pointed\". text — сообщение целиком, до 30000 знаков. Затем повтори вызов один раз.",
    );
  }
  return parsed.data.action === "edit" ? { action: "edit", text: parsed.data.text, which } : { action: "delete", beginning, which };
}

function attribute(ctx: ToolContext, name: string): string | null {
  const value = ctx.session.auth.current?.attributes[name];
  return typeof value === "string" && value !== "" ? value : null;
}

function conversationOf(ctx: ToolContext): string {
  const conversationId = attribute(ctx, "telegramConversationId");
  if (conversationId === null) {
    throw new AppError("AGENT_OWN_MESSAGE_CONTEXT_INVALID", "Не удалось определить чат, в котором нужно изменить сообщение");
  }
  return conversationId;
}

/** In an external group a stranger may have changed only what answered them. */
function isStranger(ctx: ToolContext): boolean {
  return attribute(ctx, "groupType") === "external" && attribute(ctx, "role") === "external";
}

/** Numbers of the agent's recent messages that begin with the quoted words and that the asker may have deleted. */
async function numbersByWords(dependencies: ManageOwnMessageDependencies, ctx: ToolContext, beginning: string): Promise<string[]> {
  let recent: Awaited<ReturnType<typeof ownMessageRepository.recent>>;
  try {
    recent = await dependencies.messages.recent(conversationOf(ctx));
  } catch (cause) {
    throw new AppError("AGENT_OWN_MESSAGE_LOOKUP_FAILED", "Не удалось сверить сообщение с историей чата, ничего не удалено", { cause });
  }
  const asker = attribute(ctx, "telegramUserId");
  return recent
    .filter((message) => beginsWith(message.contentText, beginning) && (!isStranger(ctx) || message.addresseeTelegramUserId === asker))
    .map((message) => message.number);
}

/** The message to change, or the reason why it is not the asker's to change. */
async function changeableMessage(dependencies: ManageOwnMessageDependencies, input: Input, ctx: ToolContext, chatId: string): Promise<OwnMessage> {
  const found = await dependencies.messages.find({
    conversationId: conversationOf(ctx),
    currentEntryId: attribute(ctx, "telegramTimelineEntryId"),
    forumTopicId: attribute(ctx, "telegramForumTopicId"),
    telegramChatId: chatId,
    which: input.which,
  });
  if (found === null && input.which.kind === "replied") {
    throw correctable(
      "AGENT_OWN_MESSAGE_NOT_FOUND",
      "Сообщение, на которое ответил человек, не найдено среди твоих сообщений, или его уже удалили.",
      "Если нужно ответить человеку или что-то ему сказать, этот инструмент не нужен: напиши слова обычным ответом. Если нужно исправить прежнее сообщение, найди его в истории чата и повтори вызов один раз с его номером или \"last\". Если его там нет, скажи, что изменить его не получится.",
    );
  }
  if (input.action === "delete" && input.which.kind === "number" && input.beginning !== null && found?.own !== true) {
    // A number missed by one is often a person's message: the refusals below would end the matter there.
    const numbers = await numbersByWords(dependencies, ctx, input.beginning);
    if (numbers.length > 0) throw otherMessageRefusal(null, input.which.number, numbers);
  }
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
  if (isStranger(ctx)) {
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
function buttonMarkup(set: ReplyButtonSet | null, written: ReplyButtonRows | null, text: string): string | null {
  const copiesNothing = (button: ReplyButton) => button.copyText !== undefined && !text.includes(button.copyText);
  if (set?.status === "active") {
    const outdated = set.buttons.flat().find(copiesNothing);
    if (outdated !== undefined) {
      throw correctable(
        "AGENT_OWN_MESSAGE_BUTTONS_OUTDATED",
        "Под сообщением стоит кнопка «Скопировать», а её текста в новом тексте нет.",
        `Кнопка копирует «${outdated.copyText}». Если этот текст ещё верен, оставь его в text дословно и повтори вызов один раз. Если он изменился, удали сообщение и ответь заново с новыми кнопками.`,
      );
    }
    return replyButtonMarkup(set.buttons, set.token);
  }
  const rows = written ?? (set === null ? [] : withoutAnswerButtons(set.buttons))
    .map((row) => row.filter((button) => !copiesNothing(button)))
    .filter((row) => row.length > 0);
  return rows.length === 0 ? null : replyButtonMarkup(rows);
}

function partlyChanged(parts: number, cause: unknown): ModelFacingError {
  const failure = new ModelFacingError({
    category: "dependency",
    code: "AGENT_OWN_MESSAGE_PARTLY_CHANGED",
    correction: "Не повторяй вызов в этом ходе. Скажи коротко, что исправлена только часть сообщения, и предложи прислать его заново целиком.",
    reason: `Исправлены не все части сообщения, а только первые: ${parts}.`,
    retryable: false,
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

/** Beginnings of the words that carry a meaning: «каток» and «катка» are one. */
function wordStems(text: string): ReadonlySet<string> {
  return new Set([...text.toLowerCase().matchAll(/[\p{L}\p{N}]{4,}/gu)].map(([word]) => word.slice(0, STEM_CHARACTERS)));
}

/** A corrected text keeps something of what it corrects; one without a word in common is an answer put in the wrong place. */
function sharesNoWord(previous: string, next: string): boolean {
  const [before, after] = [wordStems(previous), wordStems(next)];
  // «Отменено» in place of an announcement and any new text in place of «Да» are corrections.
  if (before.size < COMPARED_MIN_WORDS || after.size < COMPARED_MIN_WORDS) return false;
  return [...after].every((stem) => !before.has(stem));
}

function shownPreviousText(message: OwnMessage): string {
  const previous = Array.from(message.contentText);
  return previous.length <= PREVIOUS_TEXT_MAX_CHARACTERS ? message.contentText : `${previous.slice(0, PREVIOUS_TEXT_MAX_CHARACTERS).join("")}…`;
}

type OwnMessageEdit = Parameters<typeof ownMessageTelegram.edit>[0];

async function editConfirmed(dependencies: ManageOwnMessageDependencies, edit: OwnMessageEdit) {
  try {
    return await dependencies.telegram.edit(edit);
  } catch (error) {
    if (!isAppError(error) || error.code !== "AGENT_OWN_MESSAGE_UNCONFIRMED") throw error;
    await dependencies.pause();
    return await dependencies.telegram.edit(edit);
  }
}

/** The set learns the new words; buttons dismissed meanwhile came back with the edit, so their caption is written again. */
async function recordButtons(
  dependencies: ManageOwnMessageDependencies, set: ReplyButtonSet, chatId: string, messageId: string,
  text: string, media: Parameters<typeof replyButtonRepository.replaceMessage>[2],
): Promise<void> {
  await dependencies.buttons.replaceMessage(set.id, text, media);
  if (set.status !== "active") return;
  const fresh = await dependencies.buttons.findForMessage(chatId, messageId);
  if (fresh?.status === "dismissed") await dependencies.buttons.settle(fresh);
}

async function editMessage(dependencies: ManageOwnMessageDependencies, input: Input & { action: "edit" }, ctx: ToolContext) {
  const { chatId } = requireTelegramDeliveryTarget(ctx);
  const found = await changeableMessage(dependencies, input, ctx, chatId);
  const { output } = telegramOutputWithoutMemoryDirective({ finishReason: "stop", message: input.text });
  if (output?.kind !== "message" || containsEmptyDeliveryMarker(input.text)) {
    throw correctable("AGENT_OWN_MESSAGE_TEXT_INVALID", "В новом тексте нет слов для людей.", "Передай в text сообщение целиком. Чтобы убрать сообщение, вызови delete.");
  }
  if (REPLY_PLACE_PATTERN.test(input.text) || sharesNoWord(found.contentText, output.message)) {
    throw correctable(
      "AGENT_OWN_MESSAGE_TEXT_UNRELATED",
      "Новый текст — не исправление прежнего сообщения, и оно осталось как было.",
      "Чтобы ответить человеку или что-то сказать, напиши эти слова обычным ответом, без инструмента. Если человек просит заменить своё прежнее сообщение целиком другим, удали его через delete и ответь заново.",
    );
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
  const buttons = buttonMarkup(set, written, output.message);
  const prepared = await prepareTelegramAnswerFiles({
    agentTurnId: ctx.session.turn.id,
    markdown: await withGroupMessageLinks({
      groupId: attribute(ctx, "groupId"), markdown: output.message, telegramChatId: chatId, turnId: ctx.session.turn.id,
    }),
    workspace: () => answerWorkspaceAuthorization(ctx.session),
  });
  const chunks = presentTelegramAnswer(prepared, { replyButtons: buttons !== null });
  const parts = found.telegramMessageIds.length;
  if (chunks.length !== parts) {
    throw correctable(
      "AGENT_OWN_MESSAGE_PARTS_MISMATCH",
      `В чате это сообщение занимает частей: ${parts}, а новый текст даёт ${chunks.length}.`,
      `${chunks.length > parts
        ? "Сократи text или убери строку [[split]]"
        : `Раздели text на ${parts} ч. строкой [[split]] там же, где части были в чате`}, и повтори вызов один раз. Если частей должно стать другое число, удали сообщение и ответь заново.`,
    );
  }
  const last = chunks.at(-1)!;
  if (buttons !== null && !fitsTelegramRichMessage(`${last.text}\n\n${buttons}`)) {
    throw correctable("AGENT_OWN_MESSAGE_TEXT_INVALID", "С кнопками новый текст не помещается в одно сообщение.", "Сократи text и повтори вызов один раз.");
  }

  let media: Awaited<ReturnType<typeof ownMessageTelegram.edit>>["media"] = null;
  for (const [index, chunk] of chunks.entries()) {
    const text = chunk === last && buttons !== null ? `${chunk.text}\n\n${buttons}` : chunk.text;
    try {
      ({ media } = await editConfirmed(dependencies, {
        chatId, chunk: { format: chunk.format, media: chunk.media, text }, messageId: found.telegramMessageIds[index]!,
      }));
    } catch (error) {
      if (index > 0) throw partlyChanged(index, error);
      // A person removed it: the history must not offer it as the last message again. Other parts of a long answer
      // may still stand in the chat, so such a record stays and can be deleted.
      if (isAppError(error) && error.code === "AGENT_OWN_MESSAGE_GONE" && parts === 1) {
        await recorded(ctx, async () => await dependencies.messages.recordDeletion(found, chatId));
      }
      throw error;
    }
  }
  const projectionCompleted = await recorded(ctx, async () => {
    await dependencies.messages.recordEdit(found, chatId, stripTelegramAsideDirectives(output.message));
    if (set !== null) await recordButtons(dependencies, set, chatId, lastId, last.text, media);
  });
  return {
    changed: "edited",
    ...(found.number === null ? {} : { message: `#${found.number}` }),
    nextStep: EDITED_NEXT_STEP,
    // If the wrong message was named, this is what it must read again.
    projectionCompleted,
    previousText: shownPreviousText(found),
  };
}

async function deleteMessage(dependencies: ManageOwnMessageDependencies, input: Input & { action: "delete" }, ctx: ToolContext) {
  const { chatId } = requireTelegramDeliveryTarget(ctx);
  const found = await changeableMessage(dependencies, input, ctx, chatId);
  if (input.which.kind !== "replied" && input.beginning !== null) {
    if (!beginsWith(found.contentText, input.beginning)) {
      throw otherMessageRefusal(found, found.number, await numbersByWords(dependencies, ctx, input.beginning));
    }
    // A group shows the numbers; in a private chat the model guesses them, and equal beginnings would hide a wrong guess.
    if (input.which.kind === "number" && attribute(ctx, "telegramChatType") === "private") {
      const numbers = await numbersByWords(dependencies, ctx, input.beginning);
      if (numbers.length > 1) throw severalMessagesRefusal(numbers);
    }
  }
  const { removed } = await dependencies.telegram.delete({ chatId, messageIds: found.telegramMessageIds });
  const projectionCompleted = await recorded(ctx, async () => {
    await dependencies.buttons.dismissForMessage(chatId, found.telegramMessageIds.at(-1)!);
    await dependencies.messages.recordDeletion(found, chatId);
  });
  return {
    changed: removed === 0 ? "already_gone" : "deleted",
    ...(found.number === null ? {} : { message: `#${found.number}` }),
    nextStep: removed === 0 ? ALREADY_GONE_NEXT_STEP : DELETED_NEXT_STEP,
    previousText: shownPreviousText(found),
    projectionCompleted,
  };
}

const CORRECTIONS: Readonly<Record<string, string>> = {
  AGENT_OWN_MESSAGE_GONE: "Не повторяй вызов. Этого сообщения или его части в чате уже нет: если нужно, напиши новое.",
  AGENT_OWN_MESSAGE_NOT_TEXT: "Не повторяй вызов. Это не текстовое сообщение: его можно только удалить и прислать новое.",
  AGENT_OWN_MESSAGE_TOO_OLD: "Не повторяй вызов. Скажи, что Telegram даёт удалять сообщения только первые 48 часов, и предложи исправить текст.",
};

function changeFailure(error: unknown): ModelFacingError {
  if (error instanceof ModelFacingError) return error;
  const known = isAppError(error);
  const code = known ? error.code : "AGENT_OWN_MESSAGE_CHANGE_FAILED";
  if (!known) console.error(JSON.stringify({ code, error: error instanceof Error ? error.message : String(error) }));
  const unconfirmed = code === "AGENT_OWN_MESSAGE_UNCONFIRMED" || !known;
  const failure = new ModelFacingError({
    category: "dependency",
    code,
    correction: CORRECTIONS[code] ?? (unconfirmed
      ? "Не повторяй вызов: сообщение могло измениться. Скажи коротко, что подтверждения нет, и попроси посмотреть в чат."
      : "Не повторяй вызов в этом ходе. Скажи коротко, что изменить сообщение не получилось."),
    reason: known ? error.message.replace(new RegExp(`^${code}:\\s*`, "u"), "") : "Внутренняя ошибка при изменении сообщения.",
    retryable: false,
    sideEffectStatus: unconfirmed ? "unknown" : "not_started",
  });
  failure.cause = error;
  return failure;
}

export function createManageOwnMessageTool(dependencies: ManageOwnMessageDependencies): AnyToolDefinition {
  return defineTool({
    description: [
      "Correct (edit) or remove (delete) a message you sent to this chat earlier.",
      "It never answers anybody: an edit replaces your old words and notifies nobody. To answer or tell something, just write your answer.",
      "Use edit when a person points out a mistake in it, asks to change or add something in it (a list, a plan, an announcement), or when you notice your own mistake. text is the whole message as it must read now.",
      "Use delete only when asked to remove your message; Telegram allows it for 48 hours and gives nothing back. A message named by number is deleted only when it begins with startsWith; otherwise the refusal names the right number.",
      "A GIF, a voice message, a place, a poll or a forwarded message can only be deleted. Buttons that wait for a press stay by themselves; link and copy buttons of a message without such buttons must be written in text again.",
      "Change one message per call and wait for its result. Then follow nextStep; on an error follow correction.",
    ].join(" "),
    inputSchema,
    async execute(rawInput, ctx) {
      // A letter or a page may have woken a turn nobody asked for, and Telegram tells nobody of an edit (#637).
      requirePersonTurn(ctx.session, {
        code: "AGENT_OWN_MESSAGE_NEEDS_PERSON",
        message: "Исправлять и удалять свои прежние сообщения можно только по сообщению человека в чате. Если в прежнем есть ошибка, напишите поправку новым сообщением",
      });
      const input = parseInput(rawInput);
      try {
        return input.action === "edit" ? await editMessage(dependencies, input, ctx) : await deleteMessage(dependencies, input, ctx);
      } catch (error) {
        throw changeFailure(error);
      }
    },
  }) as AnyToolDefinition;
}

export default createManageOwnMessageTool({
  buttons: {
    dismissForMessage: replyButtonRepository.dismissForMessage,
    findForMessage: replyButtonRepository.findForMessage,
    replaceMessage: replyButtonRepository.replaceMessage,
    settle: async (set) => await replyButtonTelegram.settle(set, DISMISSED_REPLY_CAPTION),
  },
  check: async (ctx, text) => await checkTelegramCorrection({
    channel: { kind: "telegram" }, session: ctx.session, text,
  } as Parameters<typeof checkTelegramCorrection>[0]),
  messages: ownMessageRepository,
  pause: async () => await sleep(UNCONFIRMED_EDIT_PAUSE_MS),
  telegram: ownMessageTelegram,
});
