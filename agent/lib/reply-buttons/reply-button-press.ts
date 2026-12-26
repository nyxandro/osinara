/**
 * A press of a reply button, turned into the addressee's own message.
 *
 * Exports:
 * - `ReplyButtonPressOutcome`: either nothing more to do, or the message the press stands for.
 * - `createReplyButtonPressHandler`: the press boundary over the repository and Telegram, in its
 *   two steps: on arrival and in the chat queue.
 * - `acknowledgeReplyButtonPress`, `handleReplyButtonPress`: the production steps.
 * - `REPLY_BUTTON_PRESS_MESSAGE_ID_BASE`: where the message numbers of presses begin.
 *
 * Key constructs:
 * - Telegram shows a spinner on the button until the bot answers and refuses a late answer, while
 *   the chat queue may wait for a turn of minutes. So a press is decided, answered and captioned on
 *   arrival, and only the message it stands for waits for its place in the queue.
 * - Only the addressee's press counts; anyone else sees a pop-up and nothing changes.
 * - Whoever claims the press answers it: the arrival step normally, the queue step only when the
 *   arrival never claimed it (a crash in between). A pop-up of a refused press belongs to the
 *   arrival alone, so a person never gets two. Settling is idempotent, so a replayed press and a
 *   press on buttons already decided settle them again, in case an earlier edit never landed.
 * - The press becomes an ordinary inbound message from the presser and goes through the same
 *   authorization, queue, history and memory as typed text: it authorizes nothing more than the
 *   words on the button would.
 * - A press has no Telegram message number, so it gets one far above any real one, derived from
 *   its update id: a replay after a crash rebuilds exactly the same message.
 * - In a group it is a reply to the buttons' message, which is what addresses it to the agent there.
 *   In a private chat it is a reply only when that message belongs to a conversation that takes
 *   replies, so the answer lands where the question was asked; a reply to a bot message no
 *   conversation owns (a reminder, a scenario report) would open a separate one, and a conversation
 *   waiting for an approval turns replies away, so then it goes to the main conversation.
 *   In both, its text quotes the message the button was under.
 * - A scenario's "read" button (#480) goes no further than the backend: its press skips the rest of
 *   the day's runs of its scenario, answers with a pop-up and leaves «✅ Прочитано в 8:10» in place of
 *   the buttons; the model is not called. Both steps apply the skip: it is idempotent, so the queue
 *   step finishes what an arrival that failed in between left undone.
 */
import { parseTelegramUpdate, type TelegramCallbackQuery, type TelegramMessage } from "../../runtime/telegram/inbound.js";

import type { AgentScheduleSkipOutcome } from "../agent-schedules/agent-schedule-skip.js";
import { skipAgentScheduleForDay } from "../agent-schedules/agent-schedule-skip.js";
import { AppError } from "../app-error.js";
import { withoutMessageAddresses } from "../message-links/message-reference.js";
import { reminderOfferPressText } from "../reminder-offers/reminder-offer.js";
import { telegramBaseContinuationToken } from "../telegram-reply-routing.js";
import {
  DISMISSED_REPLY_CAPTION,
  parseReplyButtonCallback,
  replyButtonLabels,
  selectedReplyCaption,
  SKIP_REFUSED_CAPTIONS,
  skippedReplyCaption,
  skipScheduleIdOf,
} from "./reply-button-contract.js";
import { replyButtonRepository, type ReplyButtonPressClaim, type ReplyButtonSet } from "./reply-button-repository.js";
import { replyButtonTelegram, type ReplyButtonTelegram } from "./reply-button-telegram.js";

export const REPLY_BUTTON_PRESS_MESSAGE_ID_BASE = 2 ** 40;
const REPLY_BUTTON_QUOTE_MAX_CHARACTERS = 300;
const PRESS_NOT_FOR_YOU = "Эти кнопки предназначены не вам";
const PRESS_EXPIRED = "Эти кнопки уже не действуют";

export type ReplyButtonPressOutcome =
  | { status: "answered" }
  | { buttonMessageId: string; message: TelegramMessage; status: "message" };

interface ReplyButtonPressDependencies {
  repository: Pick<typeof replyButtonRepository, "claimPress" | "replyRouteIsOpen">;
  skipSchedule: typeof skipAgentScheduleForDay;
  telegram: ReplyButtonTelegram;
}

const SKIPPED_POP_UP = "Прочитано. Повторы на сегодня сняты";

function skipCaption(outcome: AgentScheduleSkipOutcome): string {
  return outcome.kind === "skipped" ? skippedReplyCaption(outcome.localTime) : SKIP_REFUSED_CAPTIONS[outcome.kind];
}

function skipPopUp(outcome: AgentScheduleSkipOutcome): string {
  return outcome.kind === "skipped" ? SKIPPED_POP_UP : SKIP_REFUSED_CAPTIONS[outcome.kind];
}

/**
 * The words of the message on one line: its HTML tags and entities are rich-message markup, and the
 * address of a linked message is Telegram's own number, which the model never works with.
 */
function quote(text: string): string {
  const words = withoutMessageAddresses(text).replace(/<\/?[a-z][^>]*>/giu, " ")
    .replace(/&(?:lt|gt|quot|#39|apos);/gu, (entity) => ({ "&#39;": "'", "&apos;": "'", "&gt;": ">", "&lt;": "<", "&quot;": "\"" })[entity]!)
    .replaceAll("&amp;", "&");
  const flat = words.replace(/\s+/gu, " ").trim();
  const characters = Array.from(flat);
  return characters.length <= REPLY_BUTTON_QUOTE_MAX_CHARACTERS
    ? flat
    : `${characters.slice(0, REPLY_BUTTON_QUOTE_MAX_CHARACTERS).join("").trimEnd()}…`;
}

/** What the model reads as the person's message: the tapped answer and the message it answers. */
export function replyButtonPressText(label: string, messageText: string): string {
  return `[Tapped button «${label}» under your message: «${quote(messageText)}»]`;
}

/** The same for the button that was tapped: an offered reminder names what to set and when (#636). */
function pressTextOf(set: ReplyButtonSet, label: string, messageText: string, pressedAt: Date): string {
  const offer = set.buttons.flat()[set.selectedIndex!]?.remind;
  return offer === undefined
    ? replyButtonPressText(label, messageText)
    : reminderOfferPressText(label, offer, quote(messageText), pressedAt);
}

function presserName(query: TelegramCallbackQuery): string {
  return [query.from.firstName, query.from.lastName].filter(Boolean).join(" ");
}

function rawObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AppError("AGENT_REPLY_BUTTON_PRESS_INVALID", "Telegram передал неполные данные нажатия кнопки", {
      details: { field },
    });
  }
  return value as Record<string, unknown>;
}

function pressMessage(query: TelegramCallbackQuery, set: ReplyButtonSet, updateId: string, reply: boolean): TelegramMessage {
  const update = Number(updateId);
  if (!Number.isSafeInteger(update) || update <= 0 || update >= REPLY_BUTTON_PRESS_MESSAGE_ID_BASE) {
    throw new AppError("AGENT_REPLY_BUTTON_PRESS_INVALID", "Telegram передал некорректный номер обновления для нажатия кнопки");
  }
  if (set.selectedIndex === null || set.messageText === null || set.resolvedAt === null) {
    throw new AppError("AGENT_REPLY_BUTTONS_STATE_INVALID", "Выбор по кнопке не сохранён полностью");
  }
  const label = replyButtonLabels(set.buttons)[set.selectedIndex];
  if (label === undefined) {
    throw new AppError("AGENT_REPLY_BUTTONS_STATE_INVALID", "Нажатая кнопка не найдена в сохранённом наборе");
  }
  const original = rawObject(query.raw.message, "message");
  const raw = {
    chat: original.chat,
    // The moment the press was recorded, so a replay rebuilds the same message.
    date: Math.floor(set.resolvedAt.getTime() / 1_000),
    from: rawObject(query.raw.from, "from"),
    message_id: REPLY_BUTTON_PRESS_MESSAGE_ID_BASE + update,
    text: pressTextOf(set, label, set.messageText, set.resolvedAt),
    ...(original.is_topic_message === true ? { is_topic_message: true } : {}),
    ...(original.message_thread_id === undefined ? {} : { message_thread_id: original.message_thread_id }),
    ...(reply ? { reply_to_message: original } : {}),
  };
  const parsed = parseTelegramUpdate({ message: raw, update_id: update });
  if (parsed?.kind !== "message") {
    throw new AppError("AGENT_REPLY_BUTTON_PRESS_INVALID", "Не удалось превратить нажатие кнопки в сообщение");
  }
  return parsed.message;
}

export function createReplyButtonPressHandler(dependencies: ReplyButtonPressDependencies) {
  async function answer(callbackQueryId: string, text?: string): Promise<void> {
    try {
      await dependencies.telegram.answerPress({ callbackQueryId, ...(text === undefined ? {} : { text }) });
    } catch (error) {
      // The answer only stops the button's spinner; the recorded outcome stands without it.
      console.error(JSON.stringify({
        callbackQueryId,
        code: "AGENT_REPLY_BUTTON_ANSWER_FAILED",
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof AppError && error.details !== undefined ? { details: error.details } : {}),
      }));
    }
  }

  async function settle(set: ReplyButtonSet, caption: string): Promise<void> {
    try {
      await dependencies.telegram.settle(set, caption);
    } catch (error) {
      // The decision is recorded; buttons left on screen are settled by their next press.
      console.error(JSON.stringify({
        code: "AGENT_REPLY_BUTTONS_SETTLE_FAILED",
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof AppError && error.details !== undefined ? { details: error.details } : {}),
        setId: set.id,
      }));
    }
  }

  /**
   * The caption of a decided set. Only the addressee gets this far, so the presser is the person
   * who chose; a group names them.
   */
  function decidedCaption(set: ReplyButtonSet, query: TelegramCallbackQuery): string {
    if (set.status === "dismissed" || set.selectedIndex === null) return DISMISSED_REPLY_CAPTION;
    const presser = set.telegramChatType === "private" ? null : presserName(query);
    return selectedReplyCaption(replyButtonLabels(set.buttons)[set.selectedIndex]!, presser);
  }

  /** The scenario skip of a decided set whose "read" button was pressed, or null for any other press. */
  async function skipOf(set: ReplyButtonSet): Promise<AgentScheduleSkipOutcome | null> {
    if (set.status !== "selected" || set.selectedIndex === null || set.resolvedAt === null) return null;
    const scheduleId = skipScheduleIdOf(set.buttons.flat()[set.selectedIndex]);
    if (scheduleId === null) return null;
    return await dependencies.skipSchedule({
      addresseeTelegramUserId: set.addresseeTelegramUserId,
      pressedAt: set.resolvedAt,
      // A set takes one press: its token names that press across the arrival and the queue step.
      pressId: set.token,
      scheduleId,
      // A set whose activation was never recorded was staged right before its message went out.
      sentAt: set.activatedAt ?? set.createdAt,
      telegramChatId: set.telegramChatId,
    });
  }

  /** The caption of a decided set, a "read" button's own line included. */
  async function settledCaption(set: ReplyButtonSet, query: TelegramCallbackQuery): Promise<string> {
    const skip = await skipOf(set);
    return skip === null ? decidedCaption(set, query) : skipCaption(skip);
  }

  async function claim(query: TelegramCallbackQuery): Promise<ReplyButtonPressClaim | null> {
    const parsed = query.data === undefined ? null : parseReplyButtonCallback(query.data);
    if (parsed === null || query.message === undefined) return null;
    return await dependencies.repository.claimPress({
      callbackQueryId: query.id,
      index: parsed.index,
      pressedByTelegramUserId: query.from.id,
      telegramChatId: query.message.chat.id,
      telegramMessageId: query.message.messageId,
      token: parsed.token,
    });
  }

  /**
   * Whether the press answers as a reply: always in a group; in a private chat only into a
   * conversation that owns the message and takes replies, so the choice is never turned away after
   * its caption is shown.
   */
  async function asReply(query: TelegramCallbackQuery, set: ReplyButtonSet, updateId: string): Promise<boolean> {
    if (set.telegramChatType !== "private") return true;
    const reply = pressMessage(query, set, updateId, true);
    return await dependencies.repository.replyRouteIsOpen(telegramBaseContinuationToken(reply));
  }

  return {
    /** On arrival, ahead of the chat queue: the press is decided and the person sees it at once. */
    async acknowledge(query: TelegramCallbackQuery, _updateId: string): Promise<void> {
      const claimed = await claim(query);
      if (claimed === null) {
        await answer(query.id, PRESS_EXPIRED);
        return;
      }
      if (claimed.status === "forbidden") {
        await answer(query.id, PRESS_NOT_FOR_YOU);
        return;
      }
      if (claimed.status === "expired") {
        await answer(query.id, PRESS_EXPIRED);
        // Buttons still on screen after their decision mean an earlier edit never landed.
        if (claimed.decided !== undefined) await settle(claimed.decided, await settledCaption(claimed.decided, query));
        return;
      }
      let skip: AgentScheduleSkipOutcome | null;
      try {
        skip = await skipOf(claimed.set);
      } catch (error) {
        // The queue step applies the skip again and settles the buttons; the spinner stops now.
        console.error(JSON.stringify({
          code: "AGENT_REPLY_BUTTON_SKIP_DEFERRED",
          error: error instanceof Error ? error.message : String(error),
          setId: claimed.set.id,
        }));
        if (claimed.status === "claimed") await answer(query.id);
        return;
      }
      if (claimed.status === "claimed") await answer(query.id, skip === null ? undefined : skipPopUp(skip));
      await settle(claimed.set, skip === null ? decidedCaption(claimed.set, query) : skipCaption(skip));
    },

    /** In the chat queue: the press continues as the addressee's message. */
    async continueAsMessage(query: TelegramCallbackQuery, updateId: string): Promise<ReplyButtonPressOutcome> {
      const claimed = await claim(query);
      if (claimed === null || claimed.status === "forbidden" || claimed.status === "expired") {
        return { status: "answered" };
      }
      const { set } = claimed;
      const skip = await skipOf(set);
      if (claimed.status === "claimed") await answer(query.id, skip === null ? undefined : skipPopUp(skip));
      await settle(set, skip === null ? decidedCaption(set, query) : skipCaption(skip));
      // A "read" button speaks to the backend alone: the model is not called.
      if (skip !== null) return { status: "answered" };
      return {
        buttonMessageId: set.telegramMessageId!,
        message: pressMessage(query, set, updateId, await asReply(query, set, updateId)),
        status: "message",
      };
    },
  };
}

const pressHandler = createReplyButtonPressHandler({
  repository: replyButtonRepository,
  skipSchedule: skipAgentScheduleForDay,
  telegram: replyButtonTelegram,
});

export const acknowledgeReplyButtonPress = pressHandler.acknowledge;
export const handleReplyButtonPress = pressHandler.continueAsMessage;
