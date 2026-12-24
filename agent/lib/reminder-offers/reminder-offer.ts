/**
 * The button that offers a reminder under an answer (#636): its rules, its label and its press.
 *
 * Exports:
 * - `validateReminderOffer`: the offer as the model writes it, a clock time of the person and the reminder's text.
 * - `REMINDER_OFFER_DRAFT_LABEL`, `reminderOfferLabel`: the label before the send, and the one the person sees.
 * - `settledReminderOffer`: the set ready to go out, with the offer's exact label and zone, or without the offer and why.
 * - `REMINDER_OFFERS_ATTRIBUTE`: the turn attribute that lets an answer carry an offer.
 * - `reminderOfferPressText`: what the model reads about a tapped offer.
 *
 * Key constructs:
 * - The button stays until it is tapped, so its label names a date and never «завтра», and the application writes it
 *   from the offer's own time: the words and the time cannot differ.
 * - It stands alone or beside link and copy buttons. Answer buttons go away with the person's next message, and one
 *   set cannot do both, so beside an answer the offer is the one left out.
 * - Only a turn that was shown `<reminder_offers>` may offer: a person's message in their private chat. A wake-up, a
 *   background task's result and a run by schedule are not told what was offered before, so the mark is the
 *   application's, not the model's.
 * - An offer needs the person's saved timezone and a moment still ahead; without either it is not shown.
 */
import { AppError } from "../app-error.js";
import { localToInstant } from "../reminders/reminder-timezone-followup-schedule.js";
import { parseLocalFirstRun } from "../reminders/reminder-time-input.js";
import { isAnswerButton, type ReminderOffer, type ReplyButtonRows } from "../reply-buttons/reply-button-contract.js";

const INVALID_CODE = "AGENT_REPLY_BUTTONS_INVALID";
export const REMINDER_OFFER_ABOUT_MAX_LENGTH = 200;
export const REMINDER_OFFER_DRAFT_LABEL = "⏰ Напомнить";
export const REMINDER_OFFERS_ATTRIBUTE = "reminderOffersShown";
/** Within this many days the day of the month alone cannot be read as another month's. */
const DAY_ALONE_IS_CLEAR_DAYS = 27;
/** Past this many days a day and a month alone read as this year's, so the year is named. */
const YEAR_IS_CLEAR_DAYS = 330;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1_000;
const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"] as const;

export type ReminderOfferRefusal = "beside_answers" | "no_timezone" | "not_offered_here" | "several" | "time_passed";

export function validateReminderOffer(at: string, about: string): ReminderOffer {
  const text = about.replace(/\s+/gu, " ").trim();
  if (text.length === 0 || Array.from(text).length > REMINDER_OFFER_ABOUT_MAX_LENGTH) {
    throw new AppError(INVALID_CODE, `Кнопка-напоминание называет текст напоминания в about: от 1 до ${REMINDER_OFFER_ABOUT_MAX_LENGTH} символов`);
  }
  try {
    parseLocalFirstRun(at);
  } catch (cause) {
    throw new AppError(INVALID_CODE, `Кнопка-напоминание называет время по часам человека в at, например 2026-12-28T10:00: «${at}»`, { cause });
  }
  return { about: text, at };
}

function instantOf(offer: ReminderOffer, timezone: string): Date {
  return localToInstant(parseLocalFirstRun(offer.at), timezone);
}

export function reminderOfferLabel(offer: ReminderOffer, timezone: string, now: Date): string {
  const [date, time] = offer.at.split("T") as [string, string];
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const daysAhead = (instantOf(offer, timezone).getTime() - now.getTime()) / DAY_MILLISECONDS;
  if (daysAhead < DAY_ALONE_IS_CLEAR_DAYS) return `⏰ Напомнить ${day}-го в ${time}`;
  const named = daysAhead < YEAR_IS_CLEAR_DAYS ? "" : ` ${year}`;
  return `⏰ Напомнить ${day} ${MONTHS[month - 1]}${named} в ${time}`;
}

export function settledReminderOffer(
  rows: ReplyButtonRows,
  chat: { readonly allowed: boolean; readonly now: Date; readonly timezone: string | null },
): { readonly refused: ReminderOfferRefusal | null; readonly rows: ReplyButtonRows } {
  const buttons = rows.flat();
  const offers = buttons.filter((button) => button.remind !== undefined);
  const offer = offers[0]?.remind;
  if (offer === undefined) return { refused: null, rows };
  const without = (refused: ReminderOfferRefusal) => ({
    refused,
    rows: rows.map((row) => row.filter((button) => button.remind === undefined)).filter((row) => row.length > 0),
  });
  if (!chat.allowed) return without("not_offered_here");
  if (offers.length > 1) return without("several");
  if (buttons.some((button) => button.remind === undefined && isAnswerButton(button))) return without("beside_answers");
  const { timezone } = chat;
  if (timezone === null) return without("no_timezone");
  if (instantOf(offer, timezone) <= chat.now) return without("time_passed");
  return {
    refused: null,
    rows: rows.map((row) => row.map((button) => button.remind === undefined
      ? button
      : { ...button, remind: { ...offer, timezone }, text: reminderOfferLabel(offer, timezone, chat.now) })),
  };
}

/** `quoted` is the start of the message the button stood under. */
export function reminderOfferPressText(label: string, offer: ReminderOffer, quoted: string, pressedAt: Date): string {
  if (offer.timezone === undefined) throw new AppError("AGENT_REPLY_BUTTONS_STATE_INVALID", "У предложенного напоминания не сохранён часовой пояс");
  const passed = instantOf(offer, offer.timezone) <= pressedAt;
  const request = passed
    ? `The time of this reminder, ${offer.at}, has already passed: set nothing, say so and ask when to remind instead. It was about: «${offer.about}»`
    : `Set the reminder now, unless it is already set: content «${offer.about}», localFirstRun ${offer.at}`;
  return `[Tapped button «${label}» under your message: «${quoted}». ${request}]`;
}
