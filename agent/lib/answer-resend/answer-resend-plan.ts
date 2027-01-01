/**
 * The answer plan a resend offer keeps, read back with its shape checked (#589).
 *
 * Export:
 * - `readAnswerResendPlan`: the plan, or null when it was kept by a release whose plan had another
 *   shape or is damaged: a resend never guesses what an older plan meant.
 */
import { z } from "zod";

import type { ReplyButtonRows } from "../reply-buttons/reply-button-contract.js";
import { TELEGRAM_ANSWER_PLAN_VERSION, type TelegramAnswerPlan } from "../telegram-answer-delivery.js";

const nullableString = z.string().nullable();

const replyButtonSchema = z.object({
  color: z.string().optional(),
  copyText: z.string().optional(),
  remind: z.object({ about: z.string(), at: z.string(), timezone: z.string().optional() }).optional(),
  skipScheduleId: z.string().optional(),
  stay: z.literal(true).optional(),
  text: z.string(),
  url: z.string().optional(),
});

const planSchema = z.object({
  agentSessionId: z.string().min(1),
  agentTurnId: z.string().min(1),
  applicationSessionId: z.string().min(1),
  finishReason: z.string().min(1),
  journal: z.object({
    conversationId: nullableString,
    forumTopicId: nullableString,
    groupId: nullableString,
    replyToEntryId: nullableString,
  }),
  message: z.string().min(1),
  replyButtonAttributes: z.record(z.string(), z.string()).nullable(),
  replyButtonRows: z.array(z.array(replyButtonSchema)).nullable(),
  replyParameters: z.object({
    allow_sending_without_reply: z.literal(true),
    message_id: z.number().int().positive(),
  }).nullable(),
  routeMessageThreadId: z.number().int().positive().nullable(),
  scheduled: z.object({
    applicationSessionId: z.string().min(1),
    familyId: z.string().min(1),
    forumTopicId: nullableString,
    groupId: nullableString,
    messageThreadId: nullableString,
    ownerUserId: nullableString,
    runId: z.string().min(1),
    scheduledFor: z.string().min(1),
    scope: z.enum(["family", "group", "personal"]),
    telegramChatId: z.string().min(1),
    title: z.string(),
  }).nullable(),
  scheduledSession: z.boolean(),
  target: z.object({
    botUsername: nullableString,
    chatId: z.string().min(1),
    chatType: z.enum(["channel", "group", "private", "supergroup"]).nullable(),
    messageThreadId: z.number().int().positive().nullable(),
  }),
  workspace: z.object({
    familyId: z.string().min(1),
    groupId: nullableString,
    groupType: z.enum(["external", "family_private"]).nullable(),
    role: z.enum(["external", "member", "owner", "recovery_owner"]),
    telegramChatType: z.enum(["group", "private", "supergroup"]),
    userId: nullableString,
  }).nullable(),
});

export function readAnswerResendPlan(formatVersion: number, deliveryInput: unknown): TelegramAnswerPlan | null {
  if (formatVersion !== TELEGRAM_ANSWER_PLAN_VERSION) return null;
  const parsed = planSchema.safeParse(deliveryInput);
  if (!parsed.success) return null;
  // The rows were valid buttons when the turn kept them; zod checked their fields, not their colors' names.
  return { ...parsed.data, replyButtonRows: parsed.data.replyButtonRows as ReplyButtonRows | null };
}
