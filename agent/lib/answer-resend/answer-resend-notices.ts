/**
 * The notice that an answer may not have arrived, with the button that sends it again (#589).
 *
 * Exports:
 * - `createAnswerResendNoticeDispatcher`: one minute tick of notices over a repository and a Bot API call.
 * - `dispatchAnswerResendNotices`: the production tick.
 *
 * Key constructs:
 * - A notice goes once. Telegram's rate limit is the only failure it waits out, since then Telegram
 *   said plainly that nothing was sent; any other failure, a lost answer included, fails it.
 * - A failed notice leaves the person without a word of the lost answer: it is logged for the on-call
 *   alert. A chat that refused the bot (blocked it, removed it, disconnected) is logged quietly.
 * - The button still works when a notice that looked failed did arrive.
 */
import type { JsonObject } from "../../runtime/json.js";
import type { TelegramApiResponse } from "../../runtime/telegram/api.js";

import { errorCauseFields } from "../error-cause.js";
import {
  ANSWER_RESEND_NOTICE_BATCH,
  ANSWER_RESEND_NOTICE_RATE_LIMIT_WINDOW_MINUTES,
} from "./answer-resend-config.js";
import { readAnswerResendPlan } from "./answer-resend-plan.js";
import { answerResendRepository, type AnswerResendNoticeClaim } from "./answer-resend-repository.js";
import {
  ANSWER_RESEND_BUTTON_TEXT,
  ANSWER_RESEND_CALLBACK_PREFIX,
  ANSWER_RESEND_NOTICE_TEXT,
  callAnswerResendApi,
} from "./answer-resend-telegram.js";

const FAILED_CODE = "AGENT_TELEGRAM_RESEND_NOTICE_FAILED";
const REFUSED_CODE = "AGENT_TELEGRAM_RESEND_NOTICE_REFUSED";
const STALE_CODE = "AGENT_ANSWER_RESEND_STALE";
const RATE_LIMITED_STATUS = 429;
// The bot may no longer write to the chat (blocked, removed). A 400 is not here: it may be a fault in
// the notice's own request, which only an alert would reveal.
const CHAT_REFUSED_STATUS = 403;
const GROUP_BLOCKED_PREFIX = "AGENT_GROUP_DISCONNECTED_SEND_BLOCKED";

type NoticeRepository = Pick<
  typeof answerResendRepository,
  "claimNotices" | "deferNotice" | "failStaleNotices" | "markNoticeFailed" | "markOffered"
>;

interface NoticeDependencies {
  readonly call: (method: string, body: JsonObject) => Promise<TelegramApiResponse>;
  readonly now: () => Date;
  readonly repository: NoticeRepository;
}

function noticeBody(claim: AnswerResendNoticeClaim, replyToMessageId: number | null): JsonObject {
  return {
    chat_id: claim.telegramChatId,
    ...(claim.messageThreadId === null ? {} : { message_thread_id: Number(claim.messageThreadId) }),
    reply_markup: { inline_keyboard: [[{ callback_data: `${ANSWER_RESEND_CALLBACK_PREFIX}${claim.token}`, text: ANSWER_RESEND_BUTTON_TEXT }]] },
    ...(replyToMessageId === null ? {} : { reply_parameters: { allow_sending_without_reply: true, message_id: replyToMessageId } }),
    text: ANSWER_RESEND_NOTICE_TEXT,
  };
}

function bodyField(body: unknown, ...path: string[]): unknown {
  let current = body;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function sentMessageId(response: TelegramApiResponse): string | null {
  const id = bodyField(response.body, "result", "message_id");
  return response.ok && typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

function retryAfterSeconds(response: TelegramApiResponse): number | null {
  const value = bodyField(response.body, "parameters", "retry_after");
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function createAnswerResendNoticeDispatcher(dependencies: NoticeDependencies) {
  const { repository } = dependencies;

  async function fail(claim: AnswerResendNoticeClaim, code: string, context: Record<string, unknown>): Promise<void> {
    await repository.markNoticeFailed(claim.id, claim.leaseToken, code);
    console.error(JSON.stringify({ code: FAILED_CODE, offerId: claim.id, ...context }));
  }

  async function refuse(claim: AnswerResendNoticeClaim, context: Record<string, unknown>): Promise<void> {
    await repository.markNoticeFailed(claim.id, claim.leaseToken, REFUSED_CODE);
    console.warn(JSON.stringify({ code: REFUSED_CODE, offerId: claim.id, ...context }));
  }

  async function send(claim: AnswerResendNoticeClaim): Promise<boolean> {
    const plan = readAnswerResendPlan(claim.formatVersion, claim.deliveryInput);
    if (plan === null) {
      await fail(claim, STALE_CODE, { formatVersion: claim.formatVersion, reason: "plan_unreadable" });
      return false;
    }
    let response: TelegramApiResponse;
    try {
      response = await dependencies.call("sendMessage", noticeBody(claim, plan.replyParameters?.message_id ?? null));
    } catch (error) {
      if (error instanceof Error && error.message.startsWith(GROUP_BLOCKED_PREFIX)) {
        await refuse(claim, { reason: "group_disconnected" });
        return false;
      }
      await fail(claim, FAILED_CODE, { reason: "network", ...errorCauseFields(error) });
      return false;
    }
    const messageId = sentMessageId(response);
    if (messageId !== null) {
      await repository.markOffered(claim.id, claim.leaseToken, messageId);
      console.info(JSON.stringify({ code: "AGENT_ANSWER_RESEND_NOTICE_SENT", offerId: claim.id }));
      return true;
    }
    if (response.status === RATE_LIMITED_STATUS) {
      const retryAfter = retryAfterSeconds(response);
      const deadline = claim.createdAt.getTime() + ANSWER_RESEND_NOTICE_RATE_LIMIT_WINDOW_MINUTES * 60_000;
      if (retryAfter !== null) {
        const notBefore = new Date(dependencies.now().getTime() + retryAfter * 1000);
        if (notBefore.getTime() < deadline) {
          await repository.deferNotice(claim.id, claim.leaseToken, notBefore);
          return false;
        }
      }
      await fail(claim, FAILED_CODE, { reason: "rate_limited", retryAfter, status: response.status });
      return false;
    }
    if (response.status === CHAT_REFUSED_STATUS) {
      const description = bodyField(response.body, "description");
      await refuse(claim, { reason: "refused", status: response.status, ...(typeof description === "string" ? { description } : {}) });
      return false;
    }
    await fail(claim, FAILED_CODE, { reason: response.ok ? "receipt_missing" : "http", status: response.status });
    return false;
  }

  return async function dispatchAnswerResendNotices(): Promise<number> {
    for (const offerId of await repository.failStaleNotices()) {
      console.error(JSON.stringify({ code: FAILED_CODE, offerId, reason: "sender_died" }));
    }
    // One at a time: each lease covers the one send it guards, however long the ones before it took.
    let sent = 0;
    for (let index = 0; index < ANSWER_RESEND_NOTICE_BATCH; index += 1) {
      const [claim] = await repository.claimNotices(1);
      if (claim === undefined) break;
      if (await send(claim)) sent += 1;
    }
    return sent;
  };
}

export const dispatchAnswerResendNotices = createAnswerResendNoticeDispatcher({
  call: callAnswerResendApi,
  now: () => new Date(),
  repository: answerResendRepository,
});
