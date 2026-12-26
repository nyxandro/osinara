/**
 * Moments on the chat's clock.
 *
 * Constructs covered:
 * - The night case that misled the agent: after midnight in Moscow the UTC day is still yesterday.
 * - The same instant for any moment and any zone (property), daylight saving included.
 * - Only whole UTC instants are rewritten: words, cursors and moments with an offset stay as they are.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { localMoment, localMomentParts, withLocalMoments, withLocalMomentsInText } from "./local-moment.js";

const MOSCOW = "Europe/Moscow";

describe("localMoment", () => {
  it("names the local day, not the UTC one, after midnight", () => {
    const instant = new Date("2026-12-26T21:14:27.000Z");

    expect(localMoment(instant, MOSCOW)).toBe("2026-12-27T00:14:27+03:00");
    expect(localMomentParts(instant, MOSCOW)).toEqual({ date: "2026-12-27", offset: "+03:00", time: "00:14:27", weekday: "Sunday" });
  });

  it.each([
    ["Asia/Kolkata", "2026-07-01T00:00:00.000Z", "2026-07-01T05:30:00+05:30"],
    ["America/New_York", "2026-07-01T00:00:00.000Z", "2026-06-30T20:00:00-04:00"],
    ["America/New_York", "2026-12-01T00:00:00.000Z", "2026-11-30T19:00:00-05:00"],
    ["UTC", "2026-07-01T00:00:00.120Z", "2026-07-01T00:00:00.120+00:00"],
  ])("writes the moment on the clock of %s", (timezone, instant, expected) => {
    expect(localMoment(new Date(instant), timezone)).toBe(expected);
  });

  it("keeps the instant in every zone", () => {
    fc.assert(fc.property(
      fc.date({ max: new Date("2100-01-01T00:00:00Z"), min: new Date("1900-01-01T00:00:00Z"), noInvalidDate: true }),
      fc.constantFrom(...Intl.supportedValuesOf("timeZone")),
      (instant, timezone) => {
        expect(new Date(localMoment(instant, timezone)).getTime()).toBe(instant.getTime());
      },
    ), { numRuns: 500 });
  });
});

describe("withLocalMoments", () => {
  it("rewrites the moments of a tool result and nothing else", () => {
    const result = {
      cursor: "2026-12-26T21:14:27.000Z|claim_1",
      entries: [{ content: "созвон в 2026-12-26T21:14:27Z", sentAt: "2026-12-26T21:14:27.000Z", sequence: "5754" }],
      firstRunAt: "2026-12-28T10:00:00+03:00", impossible: "2026-02-30T10:00:00Z", none: null, total: 1,
    };

    expect(withLocalMoments(result, MOSCOW)).toEqual({
      ...result, entries: [{ ...result.entries[0], sentAt: "2026-12-27T00:14:27+03:00" }],
    });
  });

  it("rewrites a moment PostgreSQL wrote into JSON itself and keeps its microseconds", () => {
    expect(withLocalMoments({ completedAt: "2026-12-26T21:14:27.123456+00:00", sentAt: "2026-12-26T21:14:27+00:00" }, MOSCOW))
      .toEqual({ completedAt: "2026-12-27T00:14:27.123456+03:00", sentAt: "2026-12-27T00:14:27+03:00" });
  });

  it("rewrites the moments of JSON carried as text", () => {
    expect(withLocalMomentsInText('{"sentAt":"2026-12-26T21:14:27.000Z","text":"в 2026-12-26T21:14:27Z \\"2026-12-26T21:14:27Z\\""}', MOSCOW))
      .toBe('{"sentAt":"2026-12-27T00:14:27+03:00","text":"в 2026-12-26T21:14:27Z \\"2026-12-26T21:14:27Z\\""}');
  });
});
