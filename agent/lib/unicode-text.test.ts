import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { cutToCodeUnits, hasUnpairedSurrogate, replaceUnpairedSurrogates } from "./unicode-text.js";

// Independent of the code under test: a UTF-8 round trip turns any unpaired surrogate into U+FFFD,
// which is what made the model hub refuse the request (17.12.2026, #612).
function survivesUtf8(text: string): boolean {
  return Buffer.from(text, "utf8").toString("utf8") === text;
}

describe("cutToCodeUnits", () => {
  it("steps back over an emoji the limit would split, as in the 17.12.2026 group history", () => {
    const text = `${"a".repeat(1_999)}🚀 **Release notes**`;

    expect(cutToCodeUnits(text, 2_000)).toBe("a".repeat(1_999));
  });

  it("keeps an emoji that ends exactly at the limit", () => {
    expect(cutToCodeUnits("ab🚀cd", 4)).toBe("ab🚀");
  });

  it("returns text within the limit unchanged, and nothing for a zero limit", () => {
    expect(cutToCodeUnits("🚀", 2)).toBe("🚀");
    expect(cutToCodeUnits("короткий", 100)).toBe("короткий");
    expect(cutToCodeUnits("🚀", 0)).toBe("");
  });

  it("returns a prefix within the limit, at most one unit shorter, that survives UTF-8", () => {
    const textAndLimit = fc.string({ maxLength: 40, unit: "binary" })
      .chain((text) => fc.tuple(fc.constant(text), fc.nat({ max: text.length + 2 })));

    fc.assert(fc.property(textAndLimit, ([text, limit]) => {
      const cut = cutToCodeUnits(text, limit);
      expect(text.startsWith(cut)).toBe(true);
      expect(cut.length).toBeLessThanOrEqual(limit);
      if (text.length > limit) expect(cut.length).toBeGreaterThanOrEqual(limit - 1);
      expect(survivesUtf8(cut)).toBe(true);
    }), { examples: [[[`${"a".repeat(1_999)}🚀`, 2_000]]] });
  });
});

describe("replaceUnpairedSurrogates and hasUnpairedSurrogate", () => {
  it("replaces half a character with U+FFFD and leaves whole characters alone", () => {
    expect(replaceUnpairedSurrogates("ok \ud83d end")).toBe("ok � end");
    expect(replaceUnpairedSurrogates("\ude80 start")).toBe("� start");
    expect(replaceUnpairedSurrogates("целый 🚀 символ")).toBe("целый 🚀 символ");
  });

  it("turns a string of any UTF-16 units into exactly what a UTF-8 encoder keeps of it", () => {
    // Any 16-bit unit, halves of pairs included: `unit: "binary"` would never produce a lone half.
    const anyCodeUnits = fc.string({ maxLength: 30, unit: fc.integer({ max: 0xffff, min: 0 }).map((code) => String.fromCharCode(code)) });

    fc.assert(fc.property(anyCodeUnits, (text) => {
      const encoded = Buffer.from(text, "utf8").toString("utf8");
      expect(replaceUnpairedSurrogates(text)).toBe(encoded);
      expect(hasUnpairedSurrogate(text)).toBe(encoded !== text);
    }), { examples: [["\ud83d"], ["\ude80\ud83d"], ["🚀\ud83d🚀"], [""]] });
  });
});
