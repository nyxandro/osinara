/**
 * The press of "send again" under the notice of a broken answer (#589).
 *
 * Exports:
 * - `isAnswerResendCallback`: whether a button's data belongs to a resend offer.
 * - `createAnswerResendCallbackHandler`: the decision of one press over injected dependencies.
 * - `handleAnswerResendCallback`: the production decision, for the chat queue.
 * - `answerResendOnArrival`: the same decision the moment the press arrives, ahead of the chat queue.
 *
 * Key constructs:
 * - The chat queue may wait minutes behind a running turn, and Telegram refuses a late answer to a
 *   press, so the press is decided on arrival; the queue decides it again in order, finding it done.
 * - A press is answered before the answer goes, which may take seconds with files.
 * - Every press sends under its own key (`<turn>/resend/<update>`): a press seen again sends nothing,
 *   and only a new press sends again. The decision is stored before any interface call, and a failed
 *   interface call never undoes it.
 */
import type {
  TelegramCallbackQuery,
  TelegramChat,
  TelegramMessageReference,
  TelegramUpdate,
  TelegramUser,
} from "../../runtime/telegram/inbound.js";

import { withRuntimeAdmission } from "../runtime-maintenance.js";
import type { TelegramAnswerPlan } from "../telegram-answer-delivery.js";
import { ANSWER_RESEND_PRESS_RENEW_MILLISECONDS } from "./answer-resend-config.js";
import { readAnswerResendPlan } from "./answer-resend-plan.js";
import {
  answerResendRepository,
  type AnswerResendClaim,
  type ClaimedAnswerResend,
} from "./answer-resend-repository.js";
import { ANSWER_RESEND_CALLBACK_PREFIX } from "./answer-resend-telegram.js";
import { productionAnswerResendDependencies, type AnswerResendResult } from "./answer-resend-send.js";

const CALLBACK_PATTERN = /^rs:([A-Za-z0-9_-]{22})$/u;

const TEXTS = {
  expired: "Прошло больше суток — этот ответ уже не отправить повторно. Код: AGENT_ANSWER_RESEND_EXPIRED",
  failed: "Не удалось отправить ответ повторно из-за сбоя. Попробуйте ещё раз. Код: AGENT_ANSWER_RESEND_FAILED",
  forbidden: "Бот больше не может писать в этот чат. Код: AGENT_ANSWER_RESEND_FORBIDDEN",
  inProgress: "Уже отправляю — подождите немного.",
  notReady: "Подождите пару секунд и нажмите ещё раз.",
  refused: "Telegram не принял этот ответ. Код: AGENT_ANSWER_RESEND_REFUSED",
  resent: "Ответ уже отправлен ещё раз.",
  sending: "Отправляю ответ ещё раз.",
  stale: "Не удалось отправить ответ повторно: после обновления бота сохранённый ответ не читается. Код: AGENT_ANSWER_RESEND_STALE",
  unknown: "Эта кнопка больше не действует. Код: AGENT_ANSWER_RESEND_UNKNOWN",
} as const;

export function isAnswerResendCallback(data: string | undefined): boolean {
  return data?.startsWith(ANSWER_RESEND_CALLBACK_PREFIX) === true;
}

export interface AnswerResendTelegram {
  answer(callbackQueryId: string, text: string, alert: boolean): Promise<void>;
  /** The notice keeps its words and says that Telegram refused the answer; its button goes. */
  markRefused(chatId: string, messageId: string): Promise<void>;
  removeButton(chatId: string, messageId: string): Promise<void>;
}

interface AnswerResendCallbackDependencies {
  /** Whether the bot may still write to this chat for this person, by the database as it is now. */
  readonly hasAccess: (plan: TelegramAnswerPlan, presser: TelegramUser, chat: TelegramChat) => Promise<boolean>;
  /** How often a running resend renews its lease (`ANSWER_RESEND_PRESS_RENEW_MILLISECONDS` in production). */
  readonly renewEveryMilliseconds: number;
  readonly repository: Pick<typeof answerResendRepository, "claimResend" | "finishResend" | "recordPress" | "renewResend">;
  readonly resend: (plan: TelegramAnswerPlan, deliveryTurnId: string) => Promise<AnswerResendResult>;
  readonly telegram: AnswerResendTelegram;
}

function logUiFailure(what: string, offerId: string | null, error: unknown): void {
  // The decision is already stored; the person sees a stale button or no pop-up, nothing worse.
  console.error(JSON.stringify({
    code: "AGENT_ANSWER_RESEND_UI_FAILED",
    error: error instanceof Error ? error.message : String(error),
    offerId,
    what,
  }));
}

/**
 * Where a press is decided: on arrival, a failure to reach the database leaves it to the chat queue,
 * which decides it later; in the queue, the person is told to press again.
 */
export type AnswerResendStage = "arrival" | "queue";

export function createAnswerResendCallbackHandler(dependencies: AnswerResendCallbackDependencies) {
  const { repository, telegram } = dependencies;

  async function answer(query: TelegramCallbackQuery, offerId: string | null, text: string, alert: boolean): Promise<void> {
    try {
      await telegram.answer(query.id, text, alert);
    } catch (error) {
      logUiFailure("answer", offerId, error);
    }
  }

  async function removeButton(chatId: string, messageId: string, offerId: string | null): Promise<void> {
    try {
      await telegram.removeButton(chatId, messageId);
    } catch (error) {
      logUiFailure("remove_button", offerId, error);
    }
  }

  /** Keeps the offer's lease alive while the answer goes; a lost renewal is logged, never fatal. */
  function keepLease(offer: ClaimedAnswerResend): () => void {
    const timer = setInterval(() => {
      repository.renewResend(offer.id, offer.leaseToken).catch((error: unknown) => {
        console.error(JSON.stringify({
          code: "AGENT_ANSWER_RESEND_LEASE_RENEW_FAILED",
          error: error instanceof Error ? error.message : String(error),
          offerId: offer.id,
        }));
      });
    }, dependencies.renewEveryMilliseconds);
    return () => clearInterval(timer);
  }

  /** How far a claimed press got, so a failure after it is handled by what already happened. */
  interface PressProgress {
    answered: boolean;
    /** Telegram confirmed the resent answer: the offer may never go back to waiting for a press. */
    delivered: boolean;
  }

  async function sendClaimed(
    query: TelegramCallbackQuery, chat: TelegramChat, offer: ClaimedAnswerResend, updateId: string, progress: PressProgress,
  ): Promise<void> {
    const plan = readAnswerResendPlan(offer.formatVersion, offer.deliveryInput);
    if (plan === null) {
      await repository.finishResend(offer.id, offer.leaseToken, { diagnosticCode: "AGENT_ANSWER_RESEND_STALE", status: "failed" });
      console.error(JSON.stringify({ code: "AGENT_ANSWER_RESEND_STALE", formatVersion: offer.formatVersion, offerId: offer.id }));
      progress.answered = true;
      await answer(query, offer.id, TEXTS.stale, true);
      await removeButton(chat.id, offer.noticeMessageId, offer.id);
      return;
    }
    if (!await dependencies.hasAccess(plan, query.from, chat)) {
      await repository.finishResend(offer.id, offer.leaseToken, { diagnosticCode: "AGENT_ANSWER_RESEND_FORBIDDEN", status: "offered" });
      console.warn(JSON.stringify({ code: "AGENT_ANSWER_RESEND_FORBIDDEN", offerId: offer.id }));
      progress.answered = true;
      await answer(query, offer.id, TEXTS.forbidden, true);
      return;
    }
    progress.answered = true;
    await answer(query, offer.id, TEXTS.sending, false);
    const stopRenewing = keepLease(offer);
    let result: AnswerResendResult;
    try {
      result = await dependencies.resend(plan, `${plan.agentTurnId}/resend/${updateId}`);
    } finally {
      stopRenewing();
    }
    if (result.status === "resent") {
      progress.delivered = true;
      await repository.finishResend(offer.id, offer.leaseToken, { status: "resent" });
      console.info(JSON.stringify({ attempts: offer.attempts, code: "AGENT_ANSWER_RESENT", offerId: offer.id }));
      await removeButton(chat.id, offer.noticeMessageId, offer.id);
      return;
    }
    if (result.status === "refused") {
      await repository.finishResend(offer.id, offer.leaseToken, { diagnosticCode: "AGENT_ANSWER_RESEND_REFUSED", status: "failed" });
      try {
        await telegram.markRefused(chat.id, offer.noticeMessageId);
      } catch (error) {
        logUiFailure("mark_refused", offer.id, error);
      }
      return;
    }
    // Unclear again, or an internal failure: the button stays, and the person decides whether to press.
    await repository.finishResend(offer.id, offer.leaseToken, {
      diagnosticCode: result.status === "unclear" ? "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS" : "AGENT_ANSWER_RESEND_FAILED",
      status: "offered",
    });
  }

  /**
   * A claimed press that failed inside the application before the answer went gives the offer back at
   * once, so the next press is not told "already sending" while nothing is sent. Once Telegram confirmed
   * the answer, the outcome is recorded again as resent and never given back: a next press would send it
   * twice. Should that record fail too, the lease runs out and the next press finds the attempt delivered.
   */
  async function resendClaimed(query: TelegramCallbackQuery, chat: TelegramChat, offer: ClaimedAnswerResend, updateId: string): Promise<void> {
    const progress: PressProgress = { answered: false, delivered: false };
    try {
      await sendClaimed(query, chat, offer, updateId, progress);
    } catch (error) {
      console.error(JSON.stringify({
        code: "AGENT_ANSWER_RESEND_FAILED",
        delivered: progress.delivered,
        error: error instanceof Error ? error.message : String(error),
        offerId: offer.id,
      }));
      const outcome = progress.delivered
        ? { status: "resent" as const }
        : { diagnosticCode: "AGENT_ANSWER_RESEND_FAILED", status: "offered" as const };
      try {
        await repository.finishResend(offer.id, offer.leaseToken, outcome);
      } catch (recordError) {
        console.error(JSON.stringify({
          code: "AGENT_ANSWER_RESEND_RELEASE_FAILED",
          error: recordError instanceof Error ? recordError.message : String(recordError),
          offerId: offer.id,
        }));
      }
      if (!progress.answered) await answer(query, offer.id, TEXTS.failed, true);
    }
  }

  async function answerDecided(query: TelegramCallbackQuery, message: TelegramMessageReference, claim: Exclude<AnswerResendClaim, { status: "claimed" | "decided" }>): Promise<void> {
    switch (claim.status) {
      case "in_progress":
        await answer(query, null, TEXTS.inProgress, false);
        return;
      case "not_ready":
        await answer(query, null, TEXTS.notReady, false);
        return;
      case "resent":
        await answer(query, null, TEXTS.resent, false);
        await removeButton(message.chat.id, message.messageId, null);
        return;
      case "failed":
        await answer(query, null, claim.diagnosticCode === "AGENT_ANSWER_RESEND_STALE" ? TEXTS.stale : TEXTS.refused, true);
        return;
      case "expired":
        await answer(query, null, TEXTS.expired, true);
        await removeButton(message.chat.id, message.messageId, null);
        return;
      case "unknown":
        await answer(query, null, TEXTS.unknown, true);
        await removeButton(message.chat.id, message.messageId, null);
        return;
    }
  }

  /** True when the press belonged to a resend offer; it is decided here unless it already was. */
  return async function handleAnswerResendCallback(
    query: TelegramCallbackQuery,
    updateId: string,
    stage: AnswerResendStage,
  ): Promise<boolean> {
    if (!isAnswerResendCallback(query.data)) return false;
    const token = CALLBACK_PATTERN.exec(query.data ?? "")?.[1];
    const message = query.message;
    let claim: AnswerResendClaim;
    try {
      if (token === undefined || message === undefined) {
        // Nothing to claim; recorded all the same, so the press is answered once.
        if (await repository.recordPress(updateId, query.data ?? "")) await answer(query, null, TEXTS.unknown, true);
        return true;
      }
      claim = await repository.claimResend({ messageId: message.messageId, telegramChatId: message.chat.id, token, updateId });
    } catch (error) {
      // Nothing was decided: on arrival the queue decides the same press later; in the queue the
      // person learns to press again.
      if (stage === "arrival") throw error;
      console.error(JSON.stringify({
        code: "AGENT_ANSWER_RESEND_FAILED",
        error: error instanceof Error ? error.message : String(error),
        updateId,
      }));
      await answer(query, null, TEXTS.failed, true);
      return true;
    }
    if (claim.status === "decided") return true;
    if (claim.status === "claimed") await resendClaimed(query, message.chat, claim.offer, updateId);
    else await answerDecided(query, message, claim);
    return true;
  };
}

const decideAnswerResendPress = createAnswerResendCallbackHandler({
  ...productionAnswerResendDependencies,
  renewEveryMilliseconds: ANSWER_RESEND_PRESS_RENEW_MILLISECONDS,
});

/** The chat queue's decision of a press; it finds a press the arrival step decided already done. */
export async function handleAnswerResendCallback(query: TelegramCallbackQuery, updateId: string): Promise<boolean> {
  return await decideAnswerResendPress(query, updateId, "queue");
}

/**
 * The press decided the moment it is stored, under the runtime admission of a callback: while the
 * application is frozen for a release it decides nothing, and the chat queue decides after it.
 */
export async function answerResendOnArrival(update: TelegramUpdate, updateId: string): Promise<void> {
  if (update.kind !== "callback_query" || !isAnswerResendCallback(update.callbackQuery.data)) return;
  const query = update.callbackQuery;
  try {
    await withRuntimeAdmission("callback", async () => { await decideAnswerResendPress(query, updateId, "arrival"); });
  } catch (error) {
    // Nothing was decided: the queue decides the same press in order; this step only spares the wait.
    console.error(JSON.stringify({
      code: "AGENT_ANSWER_RESEND_ARRIVAL_FAILED",
      error: error instanceof Error ? error.message : String(error),
      updateId,
    }));
  }
}
