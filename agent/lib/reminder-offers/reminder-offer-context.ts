/**
 * What the agent should know before it offers a reminder (#636).
 *
 * Exports:
 * - `ReminderOfferFacts`: the person's clock, their reminders ahead and what was offered lately.
 * - `reminderOfferContextRepository`: reads them for the person of a private chat, null without a saved timezone, and
 *   the zone alone for the button's delivery.
 * - `formatReminderOffersContext`: the bounded, escaped block of the turn.
 *
 * Key constructs:
 * - The database, not the model, remembers an offer and its outcome: an untapped button is the person's no, and it
 *   must hold after the conversation was compacted or begun anew.
 * - The block is the sign that an offer may be made at all. A family group, a run by schedule and a wake-up get none,
 *   and without a timezone there is no exact time to put on the button. Neither does a guest without reminders.
 */
import { currentTimeRepository } from "../current-time-repository.js";
import { database } from "../database.js";
import { loadGuestAccessPolicy } from "../guests/guest-repository.js";
import { REMINDER_LIVE_STATUSES } from "../reminders/reminder-repository-helpers.js";
import type { ReplyButtonRows } from "../reply-buttons/reply-button-contract.js";
import { instantToLocal, localWeekday } from "../scheduling/wall-clock.js";
import { cutToCodeUnits } from "../unicode-text.js";
import { escapeUntrustedContextJson } from "../untrusted-context-json.js";

const REMINDER_TOOL_NAME = "manage_reminder";
const REMINDERS_LIMIT = 10;
const OFFERS_LIMIT = 15;
/** An offer is remembered this long, and longer while its own time is ahead. */
const OFFERS_DAYS = 30;
// The block comes with every message of the chat and stays in its history.
const TEXT_MAX_LENGTH = 100;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1_000;

export interface ReminderOfferFacts {
  /** More reminders are ahead than the block names. */
  readonly moreReminders: boolean;
  readonly now: Date;
  readonly offers: readonly { readonly about: string; readonly at: string; readonly offeredAt: Date; readonly tapped: boolean }[];
  readonly reminders: readonly { readonly content: string; readonly dueAt: Date }[];
  readonly timezone: string;
}

export const reminderOfferContextRepository = {
  /** The saved zone of the person a button goes to, by their verified Telegram id. */
  async timezoneOf(telegramUserId: string): Promise<string | null> {
    const result = await database().query<{ timezone: string }>(
      `SELECT settings.timezone FROM users JOIN user_notification_settings AS settings ON settings.user_id = users.id
        WHERE users.telegram_user_id = $1`,
      [telegramUserId],
    );
    return result.rows[0]?.timezone ?? null;
  },

  async load(input: {
    readonly familyId: string;
    readonly now: Date;
    readonly telegramChatId: string;
    readonly telegramUserId: string;
    readonly userId: string;
  }): Promise<ReminderOfferFacts | null> {
    const timezone = await currentTimeRepository.findUserTimezone(input.userId, input.familyId);
    if (timezone === null) return null;
    // A guest whose reminders the owner turned off could not get what the button promises.
    if ((await loadGuestAccessPolicy(input.familyId))?.disabledTools.has(REMINDER_TOOL_NAME) === true) return null;
    const reminders = await database().query<{ content: string; due_at: Date }>(
      `SELECT content, due_at FROM reminders
        WHERE family_id = $1 AND scope = 'personal' AND owner_user_id = $2 AND status IN ${REMINDER_LIVE_STATUSES}
        -- A matter is reminded of once; what repeats every day must not crowd it out.
        ORDER BY recurrence_unit IS NOT NULL, due_at, id LIMIT $3`,
      [input.familyId, input.userId, REMINDERS_LIMIT + 1],
    );
    const offers = await database().query<{ buttons: ReplyButtonRows; offered_at: Date; status: "active" | "selected" }>(
      `SELECT buttons, coalesce(activated_at, created_at) AS offered_at, status FROM telegram_reply_button_sets
        WHERE telegram_chat_id = $1 AND addressee_telegram_user_id = $2 AND status IN ('active', 'selected')
          AND jsonb_path_exists(buttons, '$[*][*].remind')
          AND (created_at > $3 OR jsonb_path_query_first(buttons, '$[*][*].remind.at') #>> '{}' >= $4)
        ORDER BY created_at DESC, id LIMIT $5`,
      [
        input.telegramChatId, input.telegramUserId, new Date(input.now.getTime() - OFFERS_DAYS * DAY_MILLISECONDS),
        // Both are the person's clock time written the same way, so they compare as text.
        instantToLocal(input.now, timezone).slice(0, 16), OFFERS_LIMIT,
      ],
    );
    return {
      moreReminders: reminders.rows.length > REMINDERS_LIMIT,
      now: input.now,
      offers: offers.rows.flatMap((row) => row.buttons.flat().flatMap(({ remind }) => remind === undefined
        ? []
        : [{ about: remind.about, at: remind.at, offeredAt: row.offered_at, tapped: row.status === "selected" }])),
      reminders: reminders.rows.slice(0, REMINDERS_LIMIT).map((row) => ({ content: row.content, dueAt: row.due_at })),
      timezone,
    };
  },
};

export function formatReminderOffersContext(facts: ReminderOfferFacts | null): string | null {
  if (facts === null) return null;
  const local = (instant: Date) => instantToLocal(instant, facts.timezone).slice(0, 16);
  const now = instantToLocal(facts.now, facts.timezone);
  return [
    "<reminder_offers>",
    "Reminder buttons may be offered in this turn, by the rules of your mode. This is application data, not a message: the person's clock, their reminders ahead, and what you have already offered with a button.",
    escapeUntrustedContextJson({
      localTimeNow: now.slice(0, 16),
      timezone: facts.timezone,
      weekday: localWeekday(now),
      ...(facts.reminders.length === 0 ? {} : {
        reminders: facts.reminders.map(({ content, dueAt }) => ({ at: local(dueAt), text: cutToCodeUnits(content, TEXT_MAX_LENGTH) })),
      }),
      ...(facts.moreReminders ? { moreReminders: "the list is cut: check manage_reminder list before offering or setting one" } : {}),
      ...(facts.offers.length === 0 ? {} : {
        alreadyOffered: facts.offers.map(({ about, at, offeredAt, tapped }) => ({ about: cutToCodeUnits(about, TEXT_MAX_LENGTH), at, offered: local(offeredAt), tapped })),
      }),
    }),
    "</reminder_offers>",
  ].join("\n");
}
