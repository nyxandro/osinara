/**
 * The offered reminder's rules (#636).
 *
 * Constructs covered:
 * - The model's markup gives an offer only where offers are read, with its own label ignored; a time that is no real
 *   clock time and a missing or oversized text refuse the set.
 * - The label names the offer's own date in the person's zone; far dates name the month (property: the label always
 *   carries the exact day and time, fits a button and passes the rules of a label).
 * - The offer leaves the set, and nothing else does, in a turn that may not offer, beside answers, without a zone, twice in
 *   one set and for a time that has passed.
 * - A tap asks to set the reminder with its text and time; after the time it asks to set nothing.
 * - The markup survives being written back for the model.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { REPLY_BUTTON_TEXT_MAX_LENGTH, type ReplyButtonRows, validateReplyButtonLabel } from "../reply-buttons/reply-button-contract.js";
import { readReplyButtonMarkup, replyButtonMarkup } from "../reply-buttons/reply-button-markup.js";
import { reminderOfferLabel, reminderOfferPressText, settledReminderOffer } from "./reminder-offer.js";

const NOW = new Date("2026-12-24T08:00:00Z");
const ZONE = "Europe/Moscow";
const OFFER = { about: "Продлить полис: он действует до 30 декабря", at: "2026-12-28T10:00" };
const ROWS: ReplyButtonRows = [[{ remind: OFFER, text: "⏰ Напомнить" }]];
const CHAT = { allowed: true, now: NOW, timezone: ZONE };
const LINK = { text: "🌐 Продлить", url: "https://example.com" };

const markup = (attributes: string) => `Полис до 30 декабря.\n\n<tg-button-row><tg-button ${attributes}>⏰</tg-button></tg-button-row>`;

describe("reading an offered reminder", () => {
  it("takes the time and the text, not the label", () => {
    const reading = readReplyButtonMarkup(markup(`type="remind" at="${OFFER.at}" about="${OFFER.about}"`), { offers: true });
    expect(reading).toEqual({ error: null, markdown: "Полис до 30 декабря.", rows: ROWS });
    expect(readReplyButtonMarkup(`Полис.\n\n${replyButtonMarkup(ROWS)}`, { offers: true }).rows).toEqual(ROWS);
  });

  it.each([
    ["a day that does not exist", `type="remind" at="2026-02-30T10:00" about="x"`],
    ["a time with an offset", `type="remind" at="2026-12-28T10:00:00+03:00" about="x"`],
    ["no text", `type="remind" at="2026-12-28T10:00"`],
    ["a text cut by its own quotes", `type="remind" at="2026-12-28T10:00" about="Оплатить "Садик" до 10 января"`],
    ["a text cut by quotes around a Latin word", `type="remind" at="2026-12-28T10:00" about="Оплатить "Netflix" завтра"`],
    ["a text too long", `type="remind" at="2026-12-28T10:00" about="${"я".repeat(201)}"`],
  ])("refuses %s", (_name, attributes) => {
    expect(readReplyButtonMarkup(markup(attributes), { offers: true })).toMatchObject({ error: { code: "AGENT_REPLY_BUTTONS_INVALID" }, rows: null });
  });

  it("reads two offers of one answer, so that one can be asked for and the links stay", () => {
    const two = `${markup(`type="remind" at="${OFFER.at}" about="Полис"`)}\n${markup(`type="remind" at="2027-01-09T10:00" about="Садик"`)
      .split("\n\n")[1]}\n<tg-button-row><tg-button type="url" url="https://example.com">🌐 Продлить</tg-button></tg-button-row>`;
    const { error, rows } = readReplyButtonMarkup(two, { offers: true });
    expect(error).toBeNull();
    expect(settledReminderOffer(rows!, CHAT)).toEqual({ refused: "several", rows: [[LINK]] });
  });

  it("refuses it in a text that is no answer, such as a reminder's own", () => {
    expect(readReplyButtonMarkup(markup(`type="remind" at="${OFFER.at}" about="x"`))).toMatchObject({ rows: null, error: { code: "AGENT_REPLY_BUTTONS_INVALID" } });
  });
});

describe("the offer that goes out", () => {
  it("gets its date on the button and the person's zone", () => {
    expect(settledReminderOffer([...ROWS, [LINK]], CHAT)).toEqual({
      refused: null, rows: [[{ remind: { ...OFFER, timezone: ZONE }, text: "⏰ Напомнить 28-го в 10:00" }], [LINK]],
    });
    expect(reminderOfferLabel({ ...OFFER, at: "2027-02-03T09:30" }, ZONE, NOW)).toBe("⏰ Напомнить 3 февраля в 09:30");
    // A slip of the year, or a passport's term: without the year it would read as four days ahead.
    expect(reminderOfferLabel({ ...OFFER, at: "2027-12-28T10:00" }, ZONE, NOW)).toBe("⏰ Напомнить 28 декабря 2027 в 10:00");
  });

  it.each([
    ["not_offered_here", { ...CHAT, allowed: false }, ROWS],
    ["no_timezone", { ...CHAT, timezone: null }, ROWS],
    ["time_passed", { ...CHAT, now: new Date("2026-12-28T07:00:00Z") }, ROWS],
    ["several", CHAT, [...ROWS, [{ remind: { ...OFFER, at: "2026-12-29T10:00" }, text: "⏰ Напомнить" }]]],
    ["beside_answers", CHAT, [...ROWS, [{ text: "✅ Да" }]]],
  ] as const)("is left out: %s", (refused, chat, rows) => {
    const settled = settledReminderOffer([...rows, [LINK]], chat);
    expect(settled.refused).toBe(refused);
    expect(settled.rows.flat().some((button) => button.remind !== undefined)).toBe(false);
    expect(settled.rows.flat()).toEqual([...rows.flat().filter((button) => !("remind" in button)), LINK]);
  });

  it("changes nothing in a set without an offer", () => {
    const rows = [[{ text: "✅ Да" }]];
    expect(settledReminderOffer(rows, { ...CHAT, allowed: false })).toEqual({ refused: null, rows });
  });

  it("always names the exact day and time in a label a button takes", () => {
    fc.assert(fc.property(
      fc.date({ max: new Date("2028-12-31T23:59:00Z"), min: new Date("2026-12-24T08:01:00Z"), noInvalidDate: true }),
      fc.constantFrom("Europe/Moscow", "Asia/Vladivostok", "America/New_York", "UTC"),
      (date, timezone) => {
        const at = date.toISOString().slice(0, 16);
        const label = reminderOfferLabel({ about: "x", at }, timezone, NOW);
        expect(label).toContain(` ${Number(at.slice(8, 10))}`);
        expect(label.endsWith(` в ${at.slice(11)}`)).toBe(true);
        // Without a month it is the nearest such day, without a year the nearest such date.
        const days = (date.getTime() - NOW.getTime()) / 86_400_000;
        if (/-го в/u.test(label)) expect(days).toBeLessThan(28);
        if (!label.includes(at.slice(0, 4))) expect(days).toBeLessThan(331);
        expect(validateReplyButtonLabel(label)).toBe(label);
        expect(Array.from(label).length).toBeLessThanOrEqual(REPLY_BUTTON_TEXT_MAX_LENGTH);
      },
    ));
  });
});

describe("a tapped offer", () => {
  const settled = { ...OFFER, timezone: ZONE };

  it("asks to set the reminder it names", () => {
    expect(reminderOfferPressText("⏰ Напомнить 28-го в 10:00", settled, "Полис до 30 декабря.", new Date("2026-12-27T20:00:00Z")))
      .toBe("[Tapped button «⏰ Напомнить 28-го в 10:00» under your message: «Полис до 30 декабря.». " +
        "Set the reminder now, unless it is already set: content «Продлить полис: он действует до 30 декабря», localFirstRun 2026-12-28T10:00]");
  });

  it("asks to set nothing once its time has passed, by the person's clock", () => {
    const text = reminderOfferPressText("⏰", settled, "Полис.", new Date("2026-12-28T07:00:00Z"));
    expect(text).toContain("has already passed: set nothing");
    expect(text).not.toContain("Set the reminder now");
  });
});
