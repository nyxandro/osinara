/**
 * Telegram delivery policy for completed model messages.
 *
 * Exports:
 * - `CompletedTelegramOutput`: final message (a reply or a standalone message, possibly with a reaction
 *   beside it), silent reaction, deliberate silence, or interim progress decision.
 * - `completedTelegramOutput`: validates model output before Telegram delivery.
 * - `telegramOutputWithoutMemoryDirective`: the same decision, taken on text the memory-usage
 *   line has already been removed from, plus what that line named.
 *
 * The memory-usage line is transport syntax and the model writes it on every step that produces
 * text — the progress note before a tool call and the message carrying a reaction directive
 * included. It is removed here, ahead of the decision, so no branch can deliver it and so a
 * reaction written with nothing but that line is still recognized as the whole answer.
 *
 * The model is told to choose between a text and a reaction. When it writes both, both go: a finished
 * answer is never thrown away over a service line beside it.
 *
 * Reply buttons are written in the text as Telegram's button markup. They leave a final answer as
 * its buttons, or as the reason they were refused, so the delivery can attach or report them; an
 * interim note never carries buttons, and its markup is removed and reported the same way.
 *
 * Provider adapters route typed reasoning parts to dedicated runtime events that this delivery
 * policy never receives.
 */
import { AppError } from "./app-error.js";
import { containsEmptyDeliveryMarker } from "../runtime/turn/step-history.js";
import {
  readMemoryUsageDirective,
  type MemoryUsageDeclaration,
} from "./memory-usage-directive.js";
import { readReplyButtonMarkup, type ReplyButtonMarkupReading } from "./reply-buttons/reply-button-markup.js";
import { stripTelegramAsideDirectives } from "./telegram-authored-split.js";
import { readTelegramStandaloneDirective } from "./telegram-standalone-directive.js";
import type { TelegramMessageReactionEmoji } from "./telegram-message-reaction.js";
import { readTelegramReactionDirective, TELEGRAM_REACTION_TAG } from "./telegram-reaction-directive.js";

const TOOL_CALLS_FINISH_REASON = "tool-calls";

/** Button markup found in the text: present only when the model wrote some. */
export type CompletedReplyButtons = Pick<ReplyButtonMarkupReading, "error" | "rows">;

export type CompletedTelegramOutput =
  | { emoji: TelegramMessageReactionEmoji; kind: "reaction" }
  | {
    kind: "message";
    message: string;
    /** Set on the person's message once the text is delivered. */
    reaction?: TelegramMessageReactionEmoji;
    replyButtons?: CompletedReplyButtons;
    /** The record number of the message the answer goes under, when the model named one (#652). */
    replyTo?: string;
    standalone: boolean;
  }
  | { kind: "progress"; message: string; replyButtons?: CompletedReplyButtons }
  | { kind: "silence" };

function withoutReplyButtons(markdown: string): { markdown: string; replyButtons?: CompletedReplyButtons } {
  const reading = readReplyButtonMarkup(markdown, { offers: true });
  if (reading.rows === null && reading.error === null) return { markdown };
  return { markdown: reading.markdown, replyButtons: { error: reading.error, rows: reading.rows } };
}

export function completedTelegramOutput(data: {
  finishReason: string;
  message?: string | null;
}): CompletedTelegramOutput | null {
  // The runtime reports a final step the model marked as undelivered with `message: null`; that is the
  // model's deliberate silence, while a blank step is technical noise.
  if (data.message === null && data.finishReason !== TOOL_CALLS_FINISH_REASON) {
    return { kind: "silence" };
  }
  // Only completed visible assistant text should become a durable Telegram message.
  const message =
    data.message === undefined || data.message === null ? "" : data.message.trim();
  if (!message) return null;

  // Text authored before a tool call is what a person reads while a long task runs.
  if (data.finishReason === TOOL_CALLS_FINISH_REASON) {
    const { markdown: progress, replyButtons } = withoutReplyButtons(
      stripTelegramAsideDirectives(readTelegramStandaloneDirective(message).markdown),
    );
    // Transport directives belong to the final answer; interim noise is dropped, never delivered.
    if (
      !progress ||
      progress.includes(TELEGRAM_REACTION_TAG) ||
      containsEmptyDeliveryMarker(progress)
    ) {
      return null;
    }
    return { kind: "progress", message: progress, ...(replyButtons === undefined ? {} : { replyButtons }) };
  }

  // Each service line is removed in turn, so a reaction beside any of them is still the whole answer.
  const { markdown: withButtons, replyTo, standalone } = readTelegramStandaloneDirective(message);
  const { markdown: withReaction, replyButtons } = withoutReplyButtons(withButtons);
  const { emoji, found, markdown: answer } = readTelegramReactionDirective(withReaction);
  // An answer made of transport directives alone has no visible content to deliver.
  if (!stripTelegramAsideDirectives(answer)) {
    if (emoji !== null) return { emoji, kind: "reaction" };
    if (!found) return null;
    throw new AppError(
      "AGENT_TELEGRAM_REACTION_DIRECTIVE_INVALID",
      "Не удалось выбрать безопасную реакцию на сообщение",
    );
  }
  if (found && emoji === null) console.warn(JSON.stringify({ code: "AGENT_TELEGRAM_REACTION_IGNORED" }));
  return {
    kind: "message",
    message: answer,
    ...(emoji === null ? {} : { reaction: emoji }),
    ...(replyButtons === undefined ? {} : { replyButtons }),
    ...(replyTo === undefined ? {} : { replyTo }),
    standalone,
  };
}

export function telegramOutputWithoutMemoryDirective(data: {
  finishReason: string;
  message?: string | null;
}): { declaration: MemoryUsageDeclaration; output: CompletedTelegramOutput | null } {
  // `null` is the model's deliberate silence and has to stay `null` all the way through.
  if (typeof data.message !== "string") {
    return {
      declaration: { answer: "", declared: false, memoryRefs: [] },
      output: completedTelegramOutput(data),
    };
  }
  const declaration = readMemoryUsageDirective(data.message);
  return {
    declaration,
    output: completedTelegramOutput({ ...data, message: declaration.answer }),
  };
}
