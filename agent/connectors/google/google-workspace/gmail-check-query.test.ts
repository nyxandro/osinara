/**
 * Which Gmail search a schedule's mail check may watch (#638).
 *
 * Constructs covered:
 * - Ordinary searches pass, with brackets, exclusions and operators' names inside quoted text.
 * - What would make the watch silent is refused and named: time bounds, read state, own letters, spam, an open quote or
 *   bracket.
 * - Property: a search that passes stays one expression once the server adds its own time bound to it.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { gmailCheckQueryRefusal } from "./gmail-check-query.js";

const correction = (query: string) => gmailCheckQueryRefusal(query)?.contract.correction ?? null;

describe("gmailCheckQueryRefusal", () => {
  it.each([
    "from:support@shop.example",
    "from:shop.example OR subject:\"заказ 4512\"",
    "{from:a.example from:b.example} -from:me",
    "(счёт OR invoice) has:attachment -in:sent",
    "subject:\"after: 2026/12/21 is:unread (\"",
    "from:me@shop.example",
    "from:menu.example",
    "смотри before",
    "label:работа in:inbox",
    "is:important",
    "label:read-later from:shop.example",
    "label:unread-clients",
    "from:me-shop.example",
    "from:me to:me subject:счёт",
    "from:shop.example -in:spam",
    "label:spam-reports",
  ])("lets %s through", (query) => {
    expect(gmailCheckQueryRefusal(query)).toBeNull();
  });

  it.each([
    ["from:shop.example after:2026/12/24", "Уберите after:2026/12/24"],
    ["newer_than:1d from:shop.example", "Уберите newer_than:1d"],
    ["(from:a.example before:2027/01/01)", "Уберите before:2027/01/01"],
    ["from:a.example -older_than:2d", "Уберите -older_than:2d"],
    ["is:unread from:shop.example", "Уберите is:unread"],
    ["in:sent subject:договор", "Уберите in:sent"],
    ["from:me subject:договор", "Уберите from:me"],
    ["in:spam from:bank.example", "Уберите in:spam"],
    ["from:bank.example in:anywhere", "Уберите in:anywhere"],
    ["from:a.example OR (subject:счёт", "Закройте скобки"],
    ["from:a.example) OR (subject:счёт", "Закройте скобки"],
    ["{from:a.example (from:b.example}", "Закройте скобки"],
    ["subject:\"заказ 4512", "Закройте кавычку"],
  ])("refuses %s and says what to change", (query, words) => {
    expect(correction(query)).toContain(words);
  });

  it("names every problem of a search at once", () => {
    expect(correction("is:unread newer_than:1d in:sent")).toMatch(/newer_than:1d.*is:unread.*in:sent/u);
  });

  it("keeps the server's own bound outside whatever passes", () => {
    const piece = fc.constantFrom("from:a.example", "OR", "(", ")", "{", "}", "\"", "\"a (b\"", "after:2026/12/24", "-from:me", "счёт", "is:unread", "in:sent", " ");
    fc.assert(fc.property(fc.array(piece, { maxLength: 12 }).map((parts) => parts.join(" ")), (query) => {
      fc.pre(gmailCheckQueryRefusal(query) === null);
      // Read as Gmail would: text in quotes is no bracket, and the wrapping bracket closes last.
      const text = `(${query})`.replaceAll(/"[^"]*"/gu, "");
      let depth = 0;
      const closedAt: number[] = [];
      for (const [index, character] of [...text].entries()) {
        if (character === "(" || character === "{") depth += 1;
        if ((character === ")" || character === "}") && --depth === 0) closedAt.push(index);
      }
      expect(text).not.toContain("\"");
      expect(closedAt).toEqual([[...text].length - 1]);
    }));
  });
});
