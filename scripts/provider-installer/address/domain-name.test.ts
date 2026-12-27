/**
 * Pasted domain name tests.
 *
 * Constructs covered:
 * - `normalizeDomainInput`: decoration around a name is dropped, anything ambiguous is refused.
 * - Property: whatever a name is pasted with, the same DNS name comes out, and it is stable.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { normalizeDomainInput, readableDomain } from "./domain-name.js";

describe("normalizeDomainInput", () => {
  it.each([
    ["bot.example.com", "bot.example.com"],
    ["  https://Bot.Example.COM/start?x=1#y ", "bot.example.com"],
    ["http://bot.example.com:8080", "bot.example.com"],
    ["https:/bot.example.com", "bot.example.com"],
    ["«bot.example.com».", "bot.example.com"],
    ["bot . example.com.", "bot.example.com"],
    ["\u200bbot.example.com\ufeff", "bot.example.com"],
    ["бот.рф", "xn--90a0am.xn--p1ai"],
    ["xn--90a0am.xn--p1ai", "xn--90a0am.xn--p1ai"],
  ])("reads %j as %s", (input, hostname) => {
    expect(normalizeDomainInput(input)).toEqual({ hostname, ok: true });
  });

  it.each([
    "", "   ", "https://", "localhost", "мой домен example.com", "me@example.com", "bad_name.example.com",
    "8.8.8.8", "https://8.8.8.8/", "2001:db8::1", "example.123", "-a.example.com", "*.example.com", "a..example.com", "бот».example.com",
    `${"a".repeat(64)}.example.com`,
    // Cyrillic "о" inside a Latin word: looks right and leads nowhere.
    "bоt.example.com",
  ])("refuses %j with an explanation", (input) => {
    expect(normalizeDomainInput(input)).toMatchObject({
      code: "OSINARA_INSTALL_CUSTOM_HOSTNAME_INVALID",
      hint: expect.stringMatching(/\S/u),
      ok: false,
      retryable: false,
    });
  });

  it("gives the same name whatever it was pasted with", () => {
    const label = fc.stringMatching(/^[a-z]([a-z0-9]{0,10}[a-z0-9])?$/u);
    const name = fc.tuple(label, label, label).map((labels) => labels.join("."));
    const space = fc.constantFrom("", " ", "\t", "\u00a0", "\n");
    fc.assert(fc.property(
      name,
      fc.constantFrom("", "https://", "HTTP://", "//"),
      fc.constantFrom("", "/", ":443", "/path/a.b", "?q=1", ".", "#x"),
      space,
      space,
      fc.boolean(),
      (hostname, before, after, left, right, upper) => {
        const pasted = `${left}${before}${upper ? hostname.toUpperCase() : hostname}${after}${right}`;
        expect(normalizeDomainInput(pasted)).toEqual({ hostname, ok: true });
      },
    ));
  });

  it("only lets through names that stay the same when entered again", () => {
    fc.assert(fc.property(fc.string({ unit: "grapheme", maxLength: 40 }), (input) => {
      const first = normalizeDomainInput(input);
      if (first.ok) expect(normalizeDomainInput(first.hostname)).toEqual(first);
    }));
  });

  it("shows a name to its owner in the alphabet it was registered in", () => {
    expect(readableDomain("xn--90a0am.xn--p1ai")).toBe("бот.рф");
    expect(readableDomain("bot.example.com")).toBe("bot.example.com");
  });
});
