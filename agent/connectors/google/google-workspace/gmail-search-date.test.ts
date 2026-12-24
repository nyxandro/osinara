/**
 * A clock time glued to the date of a Gmail search (#633).
 *
 * Constructs covered:
 * - The searches the live agent wrote on 2026-12-21…23 are refused with their exact replacement, on every Gmail
 *   route that takes a search and in both forms of a flag.
 * - What Gmail does take, quoted text, other services and broken JSON pass untouched.
 * - Property: whatever the clock time, the time zone it was meant in and the words around it, the search is refused,
 *   its replacement passes, and no letter at the meant moment falls outside the replaced bound.
 * - The refusal reaches the model from the tool itself, before anything runs.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { ModelFacingError } from "../../host/tools.js";
import executeGoogleWorkspace from "../tools/execute_google_workspace.js";
import { gmailSearchDateRefusal } from "./gmail-search-date.js";

const list = (q: string, resource = "messages") =>
  ["gmail", "users", resource, "list", "--params", JSON.stringify({ includeSpamTrash: true, maxResults: 25, q, userId: "me" })];
const correction = (argv: string[]) => {
  const refusal = gmailSearchDateRefusal(argv);
  return refusal === null ? null : (refusal as ModelFacingError).contract.correction;
};
/** The query with every replacement the refusal names carried out, as the model is asked to do. */
function corrected(query: string): string {
  let text = query;
  for (const [, from, to] of correction(list(query))!.matchAll(/(-?[a-z]+:\s*\S+) на (-?[a-z]+:[\d/]+)/giu)) text = text.replace(from!, to!);
  return text;
}

describe("gmailSearchDateRefusal", () => {
  it.each([
    ["after:2026/12/21/1215 (from:help@support.example OR from:mailer-daemon)", "after:2026/12/21/1215 на after:2026/12/20"],
    ["after:2026/12/21/1835 (from:help@support.example OR from:bank.example)", "after:2026/12/21/1835 на after:2026/12/20"],
    ["after:2026/12/21/2115 (from:help@support.example OR from:postmaster)", "after:2026/12/21/2115 на after:2026/12/20"],
    ["after:2026/12/22/1800 (from:help@support.example OR from:shop.example)", "after:2026/12/22/1800 на after:2026/12/21"],
    ["after:2026/12/22/1800 возврат OR dispute", "after:2026/12/22/1800 на after:2026/12/21"],
    ["after:2026-12-21/18:35", "after:2026-12-21/18:35 на after:2026/12/20"],
    ["from:shop.example newer:2027-01-01T00:15:00+03:00", "newer:2027-01-01T00:15:00+03:00 на newer:2026/12/31"],
    ["(before:2026/12/31/0900)", "before:2026/12/31/0900 на before:2027/01/01"],
    ["older:2028/2/28_10:00", "older:2028/2/28_10:00 на older:2028/02/29"],
    ["-after:2026/12/21/1835", "-after:2026/12/21/1835 на -after:2026/12/22"],
    ["after: 2026/12/21/1835", "after: 2026/12/21/1835 на after:2026/12/20"],
    ["after:12/21/2026/1835", "after:12/21/2026/1835 на after:2026/12/20"],
    ["after:2026/12/21/6pm from:shop.example", "after:2026/12/21/6pm на after:2026/12/20"],
    ["after:2026/12/21/1835|from:shop.example", "after:2026/12/21/1835 на after:2026/12/20"],
    ["after:2026/12/21/1835,before:2026/12/22/1800", "after:2026/12/21/1835 на after:2026/12/20, before:2026/12/22/1800 на before:2026/12/23"],
    ["-(after:2026/12/21/1835 from:shop.example)", "after:2026/12/21/1835 на after:2026/12/22"],
    ["-(from:shop.example) after:2026/12/21/1835", "after:2026/12/21/1835 на after:2026/12/20"],
    ["-{\"(\" -before:2026/12/21/1835}", "-before:2026/12/21/1835 на -before:2026/12/22"],
  ])("refuses %s and names its replacement", (query, replacement) => {
    expect(correction(list(query))).toContain(`Замените ${replacement}, остальное не меняйте`);
  });

  it("says the mailbox was not searched, under a code of its own", () => {
    expect(gmailSearchDateRefusal(list("after:2026/12/21/1835"))).toMatchObject({
      code: "AGENT_GMAIL_SEARCH_DATE_INVALID",
      contract: { category: "input", reason: expect.stringContaining("не значит, что писем нет"), retryable: true, sideEffectStatus: "not_started" },
    });
  });

  it("names every wrong bound of a search at once", () => {
    expect(correction(list("after:2026/12/01/0800 before:2026/12/05/2000")))
      .toContain("Замените after:2026/12/01/0800 на after:2026/11/30, before:2026/12/05/2000 на before:2026/12/06, остальное");
  });

  it("does not invent a replacement for a day that does not exist", () => {
    expect(correction(list("after:2026/02/30/1200"))).toContain("такого дня нет");
    expect(correction(list("after:2026/02/30/1200"))).not.toContain("Замените");
  });

  it("checks every Gmail route that takes a search, in both forms of the flag", () => {
    for (const argv of [
      list("after:2026/12/21/1835"), list("after:2026/12/21/1835", "threads"), list("after:2026/12/21/1835", "drafts"),
      ["gmail", "users", "messages", "list", `--params=${JSON.stringify({ q: "after:2026/12/21/1835" })}`],
      ["gmail", "+triage", "--max", "20", "--query", "after:2026/12/21/1835"], ["gmail", "+triage", "--query=after:2026/12/21/1835", "--labels"],
    ]) expect(correction(argv), argv.join(" ")).toContain("after:2026/12/20");
  });

  it.each([
    "after:2026/12/20 125 (VK OR отмена)", "after:2026-12-20", "after:2026/12/20/", "after:2026/12/20 18:35", "after:1797844500 before:1797930900",
    "is:unread newer_than:1d", "older_than:30d", "newer_than:12h", "after:12/21/2026", "after:2026/12/20-2026/12/25", "subject:\"встреча after:2026/12/21/1835\"",
    "\"before:2026/12/21/1835\" from:shop.example", "hereafter:2026/12/21/1835", "after:2026/12/20) OR (from:a@shop.example", "",
  ])("leaves %s to Gmail", (query) => {
    expect(gmailSearchDateRefusal(list(query))).toBeNull();
  });

  it("leaves other commands and broken JSON alone", () => {
    for (const argv of [
      ["calendar", "events", "list", "--params", '{"q":"after:2026/12/21/1835"}'], ["drive", "files", "list", "--params", '{"q":"after:2026/12/21/1835"}'],
      ["gmail", "+send", "--to", "a@example.com", "--body", "ищи after:2026/12/21/1835"], ["gmail", "+triage", "--help"], ["gmail", "users", "messages", "list"],
      ["gmail", "users", "messages", "list", "--params", '{"q":"after:2026/12/21/1835'], ["gmail", "users", "messages", "list", "--params", '{"q":7}'],
      ["gmail", "users", "messages", "list", "--params", "null"], ["gmail", "+triage", "--query"],
    ]) expect(gmailSearchDateRefusal(argv), argv.join(" ")).toBeNull();
  });

  it("never lets a glued clock time through and never loses the moment it meant", () => {
    const HOUR = 3_600_000;
    const two = (value: number) => String(value).padStart(2, "0");
    const around = fc.constantFrom("", "from:shop.example", "(возврат OR refund)", "\"номер 48213\"", "-in:promotions", "125 ₽");
    fc.assert(fc.property(
      fc.record({
        clock: fc.tuple(fc.integer({ max: 23, min: 0 }), fc.integer({ max: 59, min: 0 })),
        day: fc.integer({ max: Date.UTC(2035, 11, 31) / (24 * HOUR), min: Date.UTC(2020, 0, 1) / (24 * HOUR) }),
        glue: fc.constantFrom("/", "T", "t", "_", "-", ":", ",", ".", "+"),
        lower: fc.boolean(), offsetHours: fc.integer({ max: 14, min: -7 }), padded: fc.boolean(), separator: fc.constantFrom("/", "-"),
        withColon: fc.boolean(), yearFirst: fc.boolean(), words: fc.tuple(around, around),
      }),
      ({ clock: [hour, minute], day, glue, lower, offsetHours, padded, separator, withColon, words, yearFirst }) => {
        const date = new Date(day * 24 * HOUR);
        const pad = padded ? two : String;
        const monthAndDay = [pad(date.getUTCMonth() + 1), pad(date.getUTCDate())];
        const written = (yearFirst ? [date.getUTCFullYear(), ...monthAndDay] : [...monthAndDay, date.getUTCFullYear()]).join(separator);
        const operator = lower ? "after" : "before";
        const query = `${words[0]} ${operator}:${written}${glue}${two(hour)}${withColon ? ":" : ""}${two(minute)} ${words[1]}`.trim();

        const replaced = corrected(query);
        expect(gmailSearchDateRefusal(list(replaced))).toBeNull();
        expect([words[0], words[1]].every((word) => replaced.includes(word))).toBe(true);
        const [, year, month, dayOfMonth] = new RegExp(`${operator}:(\\d{4})/(\\d{2})/(\\d{2})(?!\\S)`, "u").exec(replaced)!;
        const moment = date.getTime() + (hour * 60 + minute) * 60_000 - offsetHours * HOUR;
        // Gmail's documentation starts a day at midnight Pacific time; one report puts it at midnight UTC. Both must hold for
        // the lower bound; the upper one is safe by the documented reading.
        const midnightUtc = Date.UTC(Number(year), Number(month) - 1, Number(dayOfMonth));
        if (lower) {
          expect(midnightUtc + 8 * HOUR).toBeLessThanOrEqual(moment);
          expect(moment - midnightUtc).toBeLessThanOrEqual(3 * 24 * HOUR);
        } else {
          expect(midnightUtc + 7 * HOUR).toBeGreaterThan(moment);
          expect(midnightUtc - moment).toBeLessThanOrEqual(3 * 24 * HOUR);
        }
      },
    ), { examples: [
      [{ clock: [18, 35], day: Date.UTC(2026, 11, 21) / (24 * HOUR), glue: "/", lower: true, offsetHours: 3, padded: true, separator: "/", withColon: false, words: ["", "from:shop.example"], yearFirst: true }],
      [{ clock: [0, 0], day: Date.UTC(2027, 0, 1) / (24 * HOUR), glue: "T", lower: true, offsetHours: 14, padded: false, separator: "-", withColon: true, words: ["", ""], yearFirst: true }],
      [{ clock: [23, 59], day: Date.UTC(2026, 11, 31) / (24 * HOUR), glue: "/", lower: false, offsetHours: -7, padded: true, separator: "/", withColon: false, words: ["", ""], yearFirst: true }],
    ] });
  });
});

describe("execute_google_workspace", () => {
  const argv = list("after:2026/12/21/1835 from:shop.example");
  const person = {
    attributes: { telegramChatId: "101", telegramChatType: "private", telegramUserId: "101" }, authenticator: "telegram", principalId: "user-1", principalType: "user",
  };
  const session = { auth: { current: person, initiator: null }, turn: { id: "turn-1", kind: "wakeup", sequence: 1 } };

  it("denies such a search before it runs and hands the model the replacement", () => {
    const tool = executeGoogleWorkspace as unknown as { approval: (context: object) => unknown };
    expect(tool.approval({ session, toolInput: { argv } })).toEqual({ reason: expect.stringMatching(/AGENT_GMAIL_SEARCH_DATE_INVALID.*на after:2026\/12\/20/u), type: "denied" });
  });

  it("refuses it at execution as well", async () => {
    await expect(executeGoogleWorkspace.execute({ argv }, { session } as never)).rejects.toMatchObject({ code: "AGENT_GMAIL_SEARCH_DATE_INVALID" });
  });
});
