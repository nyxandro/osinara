/**
 * The answer-file boundary of a Telegram turn.
 *
 * Exports:
 * - `answerWorkspaceAuthorization`: workspace rights from the verified session, or null where the
 *   chat has no workspace at all.
 * - `checkTelegramAnswer`: the runtime's pre-delivery check of a final answer: its Telegram tags,
 *   its buttons, its files and, in a group, the messages it links to or answers (#640, #652) and
 *   foreign letters in its Russian text, named together: a corrected answer goes back once more only
 *   over foreign letters left inside a Russian word.
 * - `checkTelegramCorrection`: the same for a new text of a message already sent.
 * - `prepareTelegramAnswerFiles`: the answer laid out for delivery, files that cannot go logged.
 *
 * Key construct:
 * - Only a turn that answers a Telegram chat delivers files. A delegated child answers its parent:
 *   its file paths are text the parent may show in its own answer, where they are checked.
 * - Foreign letters are not checked in a private chat (owner's decision, 2026-12-22): a slip there bothers nobody,
 *   and the answer, already written on the person's screen, would vanish and be written again.
 */
import type { SessionAuth } from "../../runtime/context.js";
import type { FinalAnswerContext } from "../../runtime/agent-definition.js";
import { containsEmptyDeliveryMarker } from "../../runtime/turn/step-history.js";

import { isAppError } from "../app-error.js";
import { answerMessagesNotice } from "../message-links/answer-messages.js";
import { REMINDER_OFFERS_ATTRIBUTE, settledReminderOffer } from "../reminder-offers/reminder-offer.js";
import { reminderOfferContextRepository } from "../reminder-offers/reminder-offer-context.js";
import { readReplyButtonMarkup } from "../reply-buttons/reply-button-markup.js";
import { instantToLocal } from "../scheduling/wall-clock.js";
import { telegramRichTagsNotice } from "../telegram-rich-tags.js";
import { requireWorkspaceAuthorization } from "../workspaces/workspace-context.js";
import type { WorkspaceAuthorization } from "../workspaces/workspace-repository.js";
import { answerFilesNotice } from "./answer-file-check.js";
import { prepareAnswerFiles, type PreparedTelegramAnswer } from "./answer-file-delivery.js";
import { answerFileResolver } from "./answer-file-resolution.js";
import { isRestrictedChildTurn } from "../restricted-child-turn.js";
import { errorCauseFields } from "../error-cause.js";
import { foreignLettersAnswerNotice } from "../text-check/foreign-letters-notice.js";

export function answerWorkspaceAuthorization(session: { readonly auth: SessionAuth }): WorkspaceAuthorization | null {
  try {
    return requireWorkspaceAuthorization({ session });
  } catch (error) {
    if (isAppError(error) && error.code === "AGENT_WORKSPACE_CONTEXT_INVALID") return null;
    throw error;
  }
}

const GROUP_CHAT_TYPES = new Set<unknown>(["group", "supergroup"]);

function groupTextNotice(context: FinalAnswerContext): string | undefined {
  if (!GROUP_CHAT_TYPES.has(context.session.auth.current?.attributes.telegramChatType)) return undefined;
  // A deliberate silence goes to nobody: written again without its line, it would become a message.
  if (containsEmptyDeliveryMarker(context.text)) return undefined;
  try {
    return foreignLettersAnswerNotice(context.text, context.session.turn.id, context.timesReturned);
  } catch (error) {
    // A finished answer is never lost over the look of its words.
    console.error(JSON.stringify({ code: "AGENT_TEXT_CHECK_FAILED", surface: "answer", turnId: context.session.turn.id, ...errorCauseFields(error) }));
    return undefined;
  }
}

/** Why the answer's buttons cannot go out as written, or null. An offered reminder in the past is a slip of the date (#636). */
async function replyButtonsProblem(context: FinalAnswerContext): Promise<string | null> {
  const attributes = context.session.auth.current?.attributes;
  const allowed = attributes?.[REMINDER_OFFERS_ATTRIBUTE] === "true";
  const { error, rows } = readReplyButtonMarkup(context.text, { offers: allowed });
  if (error !== null) return error.message;
  const offer = rows?.flat().find((button) => button.remind !== undefined)?.remind;
  if (offer === undefined || typeof attributes?.telegramUserId !== "string") return null;
  const now = new Date();
  let timezone: string | null;
  try {
    timezone = await reminderOfferContextRepository.timezoneOf(attributes.telegramUserId);
  } catch (error) {
    // A finished answer is not lost over its button: the delivery checks it again and leaves it out if it must.
    console.error(JSON.stringify({ code: "AGENT_REMINDER_OFFER_CHECK_FAILED", turnId: context.session.turn.id, ...errorCauseFields(error) }));
    return null;
  }
  const { refused } = settledReminderOffer(rows!, { allowed, now, timezone });
  if (refused === "several") return "В одном ответе бывает одна кнопка-напоминание: оставьте самое важное дело";
  if (refused !== "time_passed" || timezone === null) return null;
  return `Кнопка-напоминание называет прошедшее время ${offer.at}, а у человека сейчас ${instantToLocal(now, timezone).slice(0, 16)}: проверьте дату и год в at`;
}

function joinedNotices(notices: ReadonlyArray<string | undefined>): string | undefined {
  const told = notices.filter((notice) => notice !== undefined);
  return told.length === 0 ? undefined : told.join("\n\n");
}

async function messagesNotice(context: FinalAnswerContext): Promise<string | undefined> {
  try {
    return await answerMessagesNotice({ attributes: context.session.auth.current?.attributes, text: context.text });
  } catch (error) {
    // A finished answer is not lost over its links: the delivery looks the messages up again.
    console.error(JSON.stringify({ code: "AGENT_ANSWER_MESSAGES_CHECK_FAILED", turnId: context.session.turn.id, ...errorCauseFields(error) }));
    return undefined;
  }
}

export async function checkTelegramAnswer(context: FinalAnswerContext & { readonly foreignWordsMeant?: boolean }): Promise<string | undefined> {
  if (isRestrictedChildTurn(context.session)) return undefined;
  // What a correction left of its tags, buttons and files is shown to the person as it is.
  if (context.timesReturned > 0) return context.channel.kind === "telegram" ? groupTextNotice(context) : undefined;
  // A private question's answer is one Rich Message too (#467): only its tags can be wrong, it has no files or buttons.
  // It may link to messages of its group, though: a wrong number is told beside the tags.
  if (context.channel.kind === "private-question") return joinedNotices([telegramRichTagsNotice(context.text), await messagesNotice(context)]);
  if (context.channel.kind !== "telegram") return undefined;
  // Telegram refuses a whole message over one wrong tag; the model fixes it like a missing file.
  const tags = telegramRichTagsNotice(context.text);
  // Refused markup would drop every button of the set, the answers too, without the model knowing.
  const buttonsProblem = await replyButtonsProblem(context);
  const buttons = buttonsProblem === null
    ? undefined
    : `Your answer was not delivered: its buttons cannot go out. ${buttonsProblem}. Write the whole answer again with the buttons fixed or removed. Do not mention this notice.`;
  const files = await answerFilesNotice({
    auth: () => answerWorkspaceAuthorization(context.session),
    resolver: answerFileResolver,
    text: context.text,
  });
  return joinedNotices([tags, buttons, files, await messagesNotice(context),
    groupTextNotice(context.foreignWordsMeant === true ? { ...context, timesReturned: 1 } : context)]);
}

/**
 * The same check for a new text of a message already sent (#641), told to the caller of a tool: a refused
 * call has no second round, so a foreign word that stands by itself is the model's own choice here.
 */
export async function checkTelegramCorrection(context: Omit<FinalAnswerContext, "timesReturned">): Promise<string | undefined> {
  const notice = await checkTelegramAnswer({ ...context, foreignWordsMeant: true, timesReturned: 0 });
  return notice
    ?.replace(/Your answer (?:was not delivered|has not gone out yet)/gu, "The message was not changed")
    .replace(/\b([Ww])rite the whole answer again/gu, (_phrase, first: string) => `${first === "W" ? "C" : "c"}all edit again with the whole corrected text`);
}

export async function prepareTelegramAnswerFiles(input: {
  readonly agentTurnId: string;
  readonly markdown: string;
  /**
   * The chat's workspace rights, or null where it has none (`answerWorkspaceAuthorization`). A resend
   * of a broken answer passes the rights its turn had, after it checked the chat's access again.
   */
  readonly workspace: () => WorkspaceAuthorization | null;
}): Promise<PreparedTelegramAnswer> {
  const answer = await prepareAnswerFiles({
    auth: input.workspace,
    markdown: input.markdown,
    resolver: answerFileResolver,
    turnId: input.agentTurnId,
  });
  if (answer.problems.length > 0) {
    // The model was asked to fix these before; the person now sees a line in place of each.
    console.error(JSON.stringify({
      agentTurnId: input.agentTurnId,
      code: "AGENT_ANSWER_FILES_NOT_ATTACHED",
      problems: answer.problems.map((problem) => problem.code),
    }));
  }
  return answer;
}
