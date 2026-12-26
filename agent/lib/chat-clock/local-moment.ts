/**
 * Moments as the model reads them: on the clock of the chat, never in UTC to be converted by hand.
 *
 * Exports:
 * - `localMoment`: `2026-12-27T00:14:27+03:00` for an instant and an IANA zone.
 * - `localMomentParts`: the same as a date, a weekday, a time and an offset.
 * - `withLocalMoments`: a JSON value with every UTC instant in it written as `localMoment`.
 * - `withLocalMomentsInText`: the same for quoted UTC instants inside a text that carries JSON.
 *
 * Key constructs:
 * - On 2026-12-26 the agent told a group in Moscow that a message came at 21:14: the history gave it UTC, and the
 *   model read the clock as local. Of 26 dated memories taken from messages written between 00:00 and 03:00 Moscow
 *   time, 21 carried the UTC day, one day behind. Arithmetic done here cannot be forgotten.
 * - No rule about it stands in the instructions, on purpose: measured on the production model, a paragraph on time
 *   zones changed nothing in the answers but made the agent open the chat's history in 2 runs of 13 instead of 8.
 * - The instant stays the same and keeps its offset, so what a tool returned can be passed back to a tool as it is.
 * - Only a string that is an instant as a whole is rewritten, so words, cursors and ids around one stay letter for
 *   letter. A message that is nothing but such a stamp is rewritten too; it names the same instant.
 */
// `Date.toISOString` writes Z; a moment PostgreSQL puts into JSON itself ends in +00:00 and may hold microseconds.
const UTC_INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?(?:Z|\+00:00)$/u;
const QUOTED_UTC_INSTANT = /"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00))"/gu;
const MINUTE_MILLISECONDS = 60_000;

export interface LocalMomentParts {
  /** `2026-12-27` */
  readonly date: string;
  /** `+03:00` */
  readonly offset: string;
  /** `00:14:27` */
  readonly time: string;
  /** `Sunday` */
  readonly weekday: string;
}

// Building a formatter costs far more than using it, and a history renders hundreds of moments. Zones are few:
// Intl refuses a name it does not know, so nothing else gets in here.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterOf(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      day: "2-digit", hour: "2-digit", hourCycle: "h23", minute: "2-digit", month: "2-digit",
      second: "2-digit", timeZone: timezone, weekday: "long", year: "numeric",
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

function offsetText(minutes: number): string {
  const absolute = Math.abs(minutes);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${minutes < 0 ? "-" : "+"}${two(Math.floor(absolute / 60))}:${two(absolute % 60)}`;
}

/** Null for a zone whose offset then was not a whole number of minutes: ISO 8601 cannot write it. */
export function localMomentParts(instant: Date, timezone: string): LocalMomentParts | null {
  const fields = new Map(formatterOf(timezone).formatToParts(instant).map(({ type, value }) => [type, value]));
  const date = `${fields.get("year")}-${fields.get("month")}-${fields.get("day")}`;
  const time = `${fields.get("hour")}:${fields.get("minute")}:${fields.get("second")}`;
  const wholeSecond = Math.floor(instant.getTime() / 1_000) * 1_000;
  const offset = (Date.parse(`${date}T${time}Z`) - wholeSecond) / MINUTE_MILLISECONDS;
  return Number.isInteger(offset) ? { date, offset: offsetText(offset), time, weekday: fields.get("weekday")! } : null;
}

export function localMoment(instant: Date, timezone: string): string {
  const parts = localMomentParts(instant, timezone);
  if (parts === null) return instant.toISOString();
  const milliseconds = instant.getUTCMilliseconds();
  const fraction = milliseconds === 0 ? "" : `.${String(milliseconds).padStart(3, "0")}`;
  return `${parts.date}T${parts.time}${fraction}${parts.offset}`;
}

function rewritten(text: string, timezone: string): string {
  const [, seconds, fraction = ""] = UTC_INSTANT.exec(text) ?? [];
  if (seconds === undefined) return text;
  const instant = new Date(`${seconds}Z`);
  // An impossible date such as 2026-02-30, which JavaScript moves into March, is somebody's text, not a moment.
  if (Number.isNaN(instant.getTime()) || !instant.toISOString().startsWith(seconds)) return text;
  const parts = localMomentParts(instant, timezone);
  return parts === null ? text : `${parts.date}T${parts.time}${/[1-9]/u.test(fraction) ? fraction : ""}${parts.offset}`;
}

export function withLocalMoments<Value>(value: Value, timezone: string): Value {
  if (typeof value === "string") return rewritten(value, timezone) as Value;
  if (Array.isArray(value)) return value.map((item) => withLocalMoments(item, timezone)) as Value;
  // Anything that is not plain JSON is left to whoever turns it into JSON.
  if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withLocalMoments(item, timezone)])) as Value;
}

export function withLocalMomentsInText(text: string, timezone: string): string {
  return text.replace(QUOTED_UTC_INSTANT, (_match, instant: string) => `"${rewritten(instant, timezone)}"`);
}
