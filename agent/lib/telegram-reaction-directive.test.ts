/**
 * The reaction block a model writes into its answer.
 *
 * Constructs covered:
 * - A block is cut out of the answer wherever it stands and the rest stays as written; what stands in
 *   code is a quotation and is left alone.
 * - A broken block is reported and never reaches a person.
 * - Property: whatever text surrounds a block, the text survives, the emoji is read, the tag is gone.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { readTelegramReactionDirective } from "./telegram-reaction-directive.js";
import { TELEGRAM_DEFAULT_REACTIONS } from "./telegram-reaction-set.js";

const block = (emoji: string): string => `<telegram-reaction>${emoji}</telegram-reaction>`;

describe("readTelegramReactionDirective", () => {
  it.each([
    ["the whole answer", block("👌"), "", "👌"],
    // The answer of 23.12.2026 that was thrown away whole.
    ["the last line", `ставлю напоминание, но честно про механику\n\n${block("👌")}`, "ставлю напоминание, но честно про механику", "👌"],
    ["the first line", `${block("👍")}\nГотово`, "Готово", "👍"],
    ["between paragraphs", `Первый\n\n${block("🔥")}\n\nВторой`, "Первый\n\nВторой", "🔥"],
    ["inside a sentence", `Хорошо ${block("👌")}`, "Хорошо", "👌"],
    ["at the start of a paragraph", `Первый\n\n${block("👍")} Второй`, "Первый\n\n Второй", "👍"],
    ["with spaces around the emoji", block(" ❤️ "), "", "❤️"],
    ["written with an attribute", "Готово\n<telegram-reaction type=\"emoji\">👍</telegram-reaction>", "Готово", "👍"],
    ["not closed", "<telegram-reaction>👍", "", "👍"],
    ["not closed after a text", "Готово\n\n<telegram-reaction>👍", "Готово", "👍"],
  ])("reads a block that is %s", (_place, answer, markdown, emoji) => {
    expect(readTelegramReactionDirective(answer)).toEqual({ emoji, found: true, markdown });
  });

  it.each([
    ["inline code", `Реакцию я ставлю блоком \`${block("👍")}\`, его видит только код.`],
    ["inline code with one tag", "Реакцию я ставлю блоком `<telegram-reaction>`."],
    ["a fenced block", `Вот так:\n\n\`\`\`\n${block("👍")}\n\`\`\``],
    ["no block at all", "Обычный ответ с ❤️"],
  ])("leaves the answer alone for %s", (_case, answer) => {
    expect(readTelegramReactionDirective(answer)).toEqual({ emoji: null, found: false, markdown: answer });
  });

  it.each([
    ["no emoji", block("не emoji"), ""],
    ["two emoji", block("🔥🔥"), ""],
    ["half a flag", block("🇦"), ""],
    ["nothing inside", block(""), ""],
    ["a tag without its pair", "Готово <telegram-reaction>", "Готово"],
    ["a word in a tag that is not closed", "<telegram-reaction>ок", ""],
    ["an emoji in an attribute", "Готово\n<telegram-reaction emoji=\"👍\"/>", "Готово"],
  ])("reports a broken block without showing it: %s", (_case, answer, markdown) => {
    expect(readTelegramReactionDirective(answer)).toEqual({ emoji: null, found: true, markdown });
  });

  it("keeps the words after a tag written without its pair in the middle of a sentence", () => {
    expect(readTelegramReactionDirective("Блок <telegram-reaction> читает только код, люди его не видят").markdown)
      .toBe("Блок  читает только код, люди его не видят");
  });

  it("takes the first usable reaction of several", () => {
    expect(readTelegramReactionDirective(`${block("нет")}\nГотово\n${block("👍")}\n${block("🔥")}`))
      .toEqual({ emoji: "👍", found: true, markdown: "Готово" });
  });

  it("keeps the words around a block, reads its emoji and leaves no tag, whatever the words are", () => {
    // Plain words: what stands in code is a quotation, covered by the examples above.
    const words = fc.string({ maxLength: 40, unit: fc.constantFrom("а", "Я", "1", " ", ",", ".", "👍", "\n", "é") });
    fc.assert(fc.property(words, words, fc.constantFrom(...TELEGRAM_DEFAULT_REACTIONS), (before, after, emoji) => {
      // Four spaces make a line of its own a code block, where nothing is transport.
      fc.pre(!/(?:^|\n) {4}/u.test(`${before}${block(emoji)}`));
      const read = readTelegramReactionDirective(`${before}${block(emoji)}${after}`);

      expect(read.emoji).toBe(emoji);
      expect(read.markdown).not.toContain("telegram-reaction");
      expect(read.markdown.replace(/\s/gu, "")).toBe(`${before}${after}`.replace(/\s/gu, ""));
    }), { examples: [["ставлю напоминание\n\n", "", "👌"], ["", "", "👍"], ["", " Молчу", "👍"]] });
  });
});
