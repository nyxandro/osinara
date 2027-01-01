/**
 * Reply buttons on the messages they go out with: a turn's final answer and a reminder.
 *
 * Exports:
 * - `TurnReplyButtons`: the buttons of a turn's last message and the bookkeeping around it.
 * - `turnReplyButtons`: the buttons the model wrote into its final answer, or null for none.
 * - `reportUndeliveredReplyButtons`: reports buttons written where they cannot go out.
 * - `reminderReplyButtons`: one reminder delivery as a rich message with its buttons, or null.
 * - `replyButtonTarget`: the verified person and chat answer buttons go to.
 * - `withCheckedSkipTargets`: a set whose "read" buttons name only scenarios of this chat (#480).
 *
 * Key constructs:
 * - An offered reminder (#636) gets its label and zone right before the send, or leaves the set there.
 * - The buttons ride on the last message of the answer, after every split and aside, written into
 *   it as Telegram markup that carries only the set's token and each button's index.
 * - Answer buttons go only to the person the turn answers, in a private chat or a family group of
 *   the turn: the target comes from the verified Telegram context, not from the model. Link and copy
 *   buttons answer nobody: alone they go out in any chat without a set, and beside answers that
 *   cannot go out they go out by themselves.
 * - The exact text is recorded before that message is sent, so the caption written after a choice
 *   lands under the same words; the message number is recorded once Telegram confirmed it. When
 *   Telegram refused its files and it went with a line in place of each, those delivered words
 *   replace the recorded ones: an edit naming files the message lacks is refused (#476).
 * - Buttons are presentation of a message that matters more: when their bookkeeping fails, the
 *   answer or the reminder goes out without them and the failure is logged. So it does when
 *   Telegram refuses the message carrying them: a refusal means nothing was delivered, so the same
 *   message goes once more without the buttons, which are discarded. Any other failure of the send
 *   may hide a delivered message and is not sent again here.
 */
import { withRefusedFiles } from "../answer-files/answer-file-delivery.js";
import { fitsTelegramRichMessage } from "../telegram-rich-markdown.js";
import { isTelegramRichMessageRefusal, type SentRichMedia, type SentTelegramMessage } from "../telegram-rich-messages.js";
import {
  findAgentScheduleSkipTargets,
  type AgentScheduleSkipTarget,
} from "../agent-schedules/agent-schedule-skip.js";
import { REMINDER_OFFERS_ATTRIBUTE, settledReminderOffer } from "../reminder-offers/reminder-offer.js";
import { reminderOfferContextRepository } from "../reminder-offers/reminder-offer-context.js";
import { acquaintanceRepository } from "../acquaintance/acquaintance-repository.js";
import {
  hasAnswerButtons,
  isAnswerButton,
  newReplyButtonToken,
  skipScheduleIds,
  withoutAnswerButtons,
  withSkipTargets,
  type ReplyButtonRows,
} from "./reply-button-contract.js";
import { replyButtonMarkup, type ReplyButtonMarkupReading } from "./reply-button-markup.js";
import { replyButtonRepository } from "./reply-button-repository.js";

export interface TurnReplyButtons {
  /** Activates the buttons under the last delivered message, if they went out with it. */
  afterDelivery(sent: readonly Pick<SentTelegramMessage, "media" | "messageId">[]): Promise<void>;
  /** Sends the last message with its buttons, or without them when they cannot go out with it. */
  sendLast(
    chunk: { readonly format: "plain" | "rich"; readonly text: string },
    post: (text: string) => Promise<SentTelegramMessage>,
  ): Promise<SentTelegramMessage>;
}

type FoundReplyButtons = Pick<ReplyButtonMarkupReading, "error" | "rows">;
type AuthAttributes = Readonly<Record<string, string | readonly string[]>>;
type ButtonChatType = "group" | "private" | "supergroup";

const BUTTON_CHAT_TYPES: ReadonlySet<string> = new Set<ButtonChatType>(["group", "private", "supergroup"]);
// The only group whose members are trusted with buttons; any other group, known or not, gets none.
const FAMILY_GROUP_TYPE = "family_private";
const TELEGRAM_USER_ID_PATTERN = /^[1-9][0-9]*$/u;

function logFailure(code: string, error: unknown, context: Record<string, string>): void {
  console.error(JSON.stringify({ code, error: error instanceof Error ? error.message : String(error), ...context }));
}

function isButtonChatType(value: unknown): value is ButtonChatType {
  return typeof value === "string" && BUTTON_CHAT_TYPES.has(value);
}

/** Who answer buttons in this chat are for: the verified person of a private chat or family group. */
export function replyButtonTarget(attributes: AuthAttributes | undefined, telegramChatId: string) {
  const chatType = attributes?.telegramChatType;
  const addressee = attributes?.telegramUserId;
  if (
    attributes?.telegramChatId !== telegramChatId ||
    typeof addressee !== "string" || !TELEGRAM_USER_ID_PATTERN.test(addressee) ||
    !isButtonChatType(chatType) ||
    (chatType !== "private" && attributes.groupType !== FAMILY_GROUP_TYPE)
  ) {
    return null;
  }
  const topic = attributes.telegramForumTopicId;
  return {
    addresseeTelegramUserId: addressee,
    ...(chatType === "private" && typeof topic === "string" ? { messageThreadId: topic } : {}),
    telegramChatId,
    telegramChatType: chatType,
  };
}

/**
 * The set with each "read" button checked against the scenarios of this chat (#480): one naming a
 * scenario the person cannot read here becomes a plain answer, so its press reaches the agent.
 */
export async function withCheckedSkipTargets(
  rows: ReplyButtonRows,
  target: AgentScheduleSkipTarget,
  context: string,
): Promise<ReplyButtonRows> {
  const named = skipScheduleIds(rows);
  if (named.length === 0) return rows;
  const valid = await findAgentScheduleSkipTargets({ ...target, scheduleIds: named });
  if (valid.size < named.length) {
    console.error(JSON.stringify({ code: "AGENT_REPLY_BUTTON_SKIP_TARGET_INVALID", context, invalid: named.length - valid.size }));
  }
  return withSkipTargets(rows, valid);
}

/**
 * The set with its offered reminder dated and labelled for the person it goes to, or without the offer
 * when it cannot go out (#636). The answer's own words lose nothing by it.
 */
async function withSettledReminderOffer(
  rows: ReplyButtonRows,
  target: { readonly addresseeTelegramUserId: string; readonly offersAllowed: boolean },
  agentTurnId: string,
): Promise<ReplyButtonRows> {
  if (!rows.flat().some((button) => button.remind !== undefined)) return rows;
  const settled = settledReminderOffer(rows, {
    now: new Date(),
    allowed: target.offersAllowed,
    timezone: await reminderOfferContextRepository.timezoneOf(target.addresseeTelegramUserId),
  });
  if (settled.refused !== null) {
    console.info(JSON.stringify({ agentTurnId, code: "AGENT_REMINDER_OFFER_NOT_SHOWN", reason: settled.refused }));
  }
  return settled.rows;
}

/** The buttons of a question or a tip for a new person wait for the tap (#660). */
async function withStayingAnswers(rows: ReplyButtonRows, chatType: ButtonChatType, agentTurnId: string): Promise<ReplyButtonRows> {
  if (chatType !== "private" || !await acquaintanceRepository.raisedInTurn(agentTurnId)) return rows;
  return rows.map((row) => row.map((button) => isAnswerButton(button) ? { ...button, stay: true as const } : button));
}

/** Link and copy buttons alone: written into the last message, with no set to stage or activate. */
function unstagedReplyButtons(rows: ReplyButtonRows, agentTurnId: string): TurnReplyButtons {
  return {
    async afterDelivery() {
      // Nothing waits for a press: Telegram opens the page or copies the text itself.
    },
    async sendLast(chunk, post) {
      if (chunk.format !== "rich") {
        console.error(JSON.stringify({ agentTurnId, code: "AGENT_REPLY_BUTTONS_FORMAT_INVALID" }));
        return await post(chunk.text);
      }
      const text = `${chunk.text}\n\n${replyButtonMarkup(rows)}`;
      if (!fitsTelegramRichMessage(text)) {
        console.error(JSON.stringify({ agentTurnId, code: "AGENT_REPLY_BUTTONS_TOO_LARGE" }));
        return await post(chunk.text);
      }
      try {
        return await post(text);
      } catch (error) {
        if (!isTelegramRichMessageRefusal(error)) throw error;
        console.error(JSON.stringify({ agentTurnId, code: "AGENT_REPLY_BUTTONS_REJECTED" }));
        return await post(chunk.text);
      }
    },
  };
}

export function turnReplyButtons(input: {
  agentSessionId: string;
  agentTurnId: string;
  attributes: AuthAttributes | undefined;
  found: FoundReplyButtons | undefined;
  telegramChatId: string;
}): TurnReplyButtons | null {
  if (input.found === undefined) return null;
  if (input.found.rows === null) {
    logFailure("AGENT_REPLY_BUTTONS_REFUSED", input.found.error, { agentTurnId: input.agentTurnId });
    return null;
  }
  if (!hasAnswerButtons(input.found.rows)) return unstagedReplyButtons(input.found.rows, input.agentTurnId);
  const verifiedTarget = replyButtonTarget(input.attributes, input.telegramChatId);
  if (verifiedTarget === null) {
    console.error(JSON.stringify({ agentTurnId: input.agentTurnId, code: "AGENT_REPLY_BUTTONS_TARGET_INVALID" }));
    const utility = withoutAnswerButtons(input.found.rows);
    return utility.length === 0 ? null : unstagedReplyButtons(utility, input.agentTurnId);
  }
  const target = verifiedTarget;
  const buttons = input.found.rows;
  let sentWithoutButtons = false;

  /** The text of the last message with its buttons and their staged set, or as it was. */
  async function withButtons(chunk: { readonly format: "plain" | "rich"; readonly text: string }) {
    if (chunk.format !== "rich") {
      // The presentation sends an answer with buttons rich; a plain message cannot carry them.
      console.error(JSON.stringify({ agentTurnId: input.agentTurnId, code: "AGENT_REPLY_BUTTONS_FORMAT_INVALID" }));
      return null;
    }
    try {
      const checked = await withSettledReminderOffer(
        await withCheckedSkipTargets(buttons, target, input.agentTurnId),
        { ...target, offersAllowed: input.attributes?.[REMINDER_OFFERS_ATTRIBUTE] === "true" },
        input.agentTurnId,
      );
      if (checked.length === 0) return null;
      // The set's token is not known yet; a fresh one has the same length, so the size is final.
      if (!fitsTelegramRichMessage(`${chunk.text}\n\n${replyButtonMarkup(checked, newReplyButtonToken())}`)) {
        console.error(JSON.stringify({ agentTurnId: input.agentTurnId, code: "AGENT_REPLY_BUTTONS_TOO_LARGE" }));
        return null;
      }
      // Only link and copy buttons are left beside an offer that could not go out: nothing waits for a press.
      if (!hasAnswerButtons(checked)) return { setId: null, text: `${chunk.text}\n\n${replyButtonMarkup(checked)}` };
      // A replay of the same turn finds its staged set again and keeps its token.
      const set = await replyButtonRepository.stageForTurn({
        ...target,
        agentSessionId: input.agentSessionId,
        agentTurnId: input.agentTurnId,
        buttons: await withStayingAnswers(checked, target.telegramChatType, input.agentTurnId),
        messageText: chunk.text,
        token: newReplyButtonToken(),
      });
      return { setId: set.id, text: `${chunk.text}\n\n${replyButtonMarkup(set.buttons, set.token)}` };
    } catch (error) {
      logFailure("AGENT_REPLY_BUTTONS_STAGING_FAILED", error, { agentTurnId: input.agentTurnId });
      return null;
    }
  }

  return {
    async afterDelivery(sent) {
      const last = sent.at(-1);
      if (last === undefined || sentWithoutButtons) return;
      try {
        // By the turn, not by a set this attempt staged: a replay that finds the answer already
        // delivered sends nothing, yet the buttons of the first attempt went out with it.
        // The caption's later edit of that message must name its files again.
        await replyButtonRepository.activateForTurn(input.agentTurnId, last.messageId, last.media ?? []);
      } catch (error) {
        // Unactivated buttons still accept their press; only a later message of the addressee
        // does not remove them.
        logFailure("AGENT_REPLY_BUTTONS_ACTIVATION_FAILED", error, { agentTurnId: input.agentTurnId });
      }
    },
    async sendLast(chunk, post) {
      const attached = await withButtons(chunk);
      if (attached === null) return await post(chunk.text);
      let sent: SentTelegramMessage;
      try {
        sent = await post(attached.text);
      } catch (error) {
        if (!isTelegramRichMessageRefusal(error)) throw error;
        // The transport has just logged Telegram's reason with the refusal.
        console.error(JSON.stringify({ agentTurnId: input.agentTurnId, code: "AGENT_REPLY_BUTTONS_REJECTED" }));
        sentWithoutButtons = true;
        try {
          if (attached.setId !== null) await replyButtonRepository.discard(attached.setId);
        } catch (discardError) {
          // The set stays staged and is never activated: nobody can tap buttons that were not sent.
          logFailure("AGENT_REPLY_BUTTONS_DISCARD_FAILED", discardError, { setId: String(attached.setId) });
        }
        return await post(chunk.text);
      }
      if (sent.refusedFiles !== undefined && attached.setId !== null) {
        // The buttons went out under these words; the files they name in the staged text did not.
        try {
          await replyButtonRepository.replaceMessageText(attached.setId, withRefusedFiles(chunk.text, sent.refusedFiles));
        } catch (error) {
          // The answer is delivered and its buttons work; only their later edit will be refused.
          logFailure("AGENT_REPLY_BUTTONS_TEXT_UPDATE_FAILED", error, { setId: attached.setId });
        }
      }
      return sent;
    },
  };
}

/** Buttons in a note written before a tool call: removed from it, reported, never delivered. */
export function reportUndeliveredReplyButtons(
  found: FoundReplyButtons | undefined,
  context: { agentTurnId: string },
): void {
  if (found === undefined) return;
  console.error(JSON.stringify({ agentTurnId: context.agentTurnId, code: "AGENT_REPLY_BUTTONS_OUTSIDE_ANSWER" }));
}

/**
 * A reminder with buttons goes out as a rich message, the only kind that carries them; its message
 * text is staged first so a choice can be captioned under it, and the files of that message are kept
 * once it is out, since the caption's edit must name them again. A group-chat reminder never has
 * answer buttons: they belong to the trusted zones. Its link and copy buttons, like any reminder's
 * without answers, go out without a set.
 */
export async function reminderReplyButtons(input: {
  addresseeTelegramUserId: string | null;
  buttons: ReplyButtonRows | null;
  /** The rich markdown of the reminder's message without its buttons. */
  messageText: string;
  reminderId: string;
  scope: "family" | "group" | "personal";
  telegramChatId: string;
  telegramChatType: string | null;
}): Promise<{
  activate(messageId: string, media: readonly SentRichMedia[]): Promise<void>;
  discard(): Promise<void>;
  markdown: string;
} | null> {
  if (input.buttons === null) return null;
  const { messageText } = input;
  const unstaged = (rows: ReplyButtonRows) => ({
    activate: async () => {},
    discard: async () => {},
    markdown: `${messageText}\n\n${replyButtonMarkup(rows)}`,
  });
  if (!hasAnswerButtons(input.buttons)) return unstaged(input.buttons);
  const chatType = input.telegramChatType;
  if (input.scope === "group" || input.addresseeTelegramUserId === null || !isButtonChatType(chatType)) {
    console.error(JSON.stringify({ code: "AGENT_REMINDER_BUTTONS_TARGET_INVALID", reminderId: input.reminderId }));
    const utility = withoutAnswerButtons(input.buttons);
    return utility.length === 0 ? null : unstaged(utility);
  }
  let set: Awaited<ReturnType<typeof replyButtonRepository.stageForReminder>>;
  try {
    set = await replyButtonRepository.stageForReminder({
      addresseeTelegramUserId: input.addresseeTelegramUserId,
      buttons: input.buttons,
      messageText,
      reminderId: input.reminderId,
      telegramChatId: input.telegramChatId,
      telegramChatType: chatType,
      token: newReplyButtonToken(),
    });
  } catch (error) {
    logFailure("AGENT_REMINDER_BUTTONS_STAGING_FAILED", error, { reminderId: input.reminderId });
    return null;
  }
  return {
    activate: async (messageId, media) => await replyButtonRepository.activate(set.id, messageId, media),
    discard: async () => await replyButtonRepository.discard(set.id),
    markdown: `${messageText}\n\n${replyButtonMarkup(set.buttons, set.token)}`,
  };
}
