/**
 * The first words that prove which own message is meant before it is deleted for good (#641).
 *
 * Constructs covered:
 * - The words are compared as a person reads them: markup, links, tags, case and punctuation do not matter.
 * - The quotation may stop anywhere, inside a link or a tag included.
 * - Another message is never taken for the named one, a shorter one included.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { beginsWith } from "./own-message-beginning.js";

const LETTERS = [..."абвгдеёжзийклмнАБВЁabcXYZ0123456789"];
const word = fc.array(fc.constantFrom(...LETTERS), { maxLength: 8, minLength: 1 }).map((letters) => letters.join(""));
/** One word as the model, the history or a person may write it. */
const dressings: ReadonlyArray<(text: string) => string> = [
  (text) => text, (text) => `**${text}**`, (text) => `[${text}](https://example.com/a?b=1)`, (text) => `[${text}](#4415)`, (text) => `<b>${text}</b>`,
  (text) => `«${text}»,`, (text) => `${text}:`, (text) => text.toUpperCase(), (text) => `\`${text}\``, (text) => `- ${text}\n`, (text) => `🎉 ${text}`,
];
const dressed = fc.array(fc.tuple(word, fc.constantFrom(...dressings), fc.constantFrom(...dressings)), { maxLength: 12, minLength: 1 });

describe("beginsWith", () => {
  it.each([
    ["Дописала: завтра в семь в семейной группе", "Дописала", true],
    ["Дописала: завтра в семь в семейной группе", "дописала завтра в се", true],
    ["\n\n**Сегодня** после 15:00 пришло одно письмо", "Сегодня после 15:00", true],
    ["<p>Ещё раз: <b>каток</b> в 12:00</p>", "еще раз — каток", true],
    ["[Илья кидал](https://t.me/c/1/7877) отчёт", "Илья кидал отчёт", true],
    ["[[reply:#44]]\nФилипп, билет 2 340 ₽", "Филипп, билет", true],
    // The production case: the neighbour of the message the person named (27.12.2026).
    ["Сегодня после 15:00 пришло одно письмо", "Дописала: завтра в семь", false],
    ["Да", "Да, берём", false],
    ["Каток в 12:00", "в 12:00", false],
    ["Тип Map<string, number> хранит пары", "Тип Map<string", true],
    ["Если x<y, берём первый; если x>y, второй", "Если x<y, берём первый", true],
    // Words after «<» prove as much as any other: only markup cut by the end of the quotation is left out.
    ["Если x<y, берём первый", "Если x<z, берём второй", false],
    ["Тип Map<string, number> хранит", "Тип Map<strange", false],
    ["Маршрут <u>на завтра</u>", "Маршрут <u", true],
    ["Встреча <tg-time unix=\"1\">в 7</tg-time> утра", "Встреча <tg-time unix=\"1", true],
    ["[Отчёт за год](https://example.com/2026/report) готов", "[Отчёт за год](https://example.com/20", true],
    ["<details><summary>Маршрут</summary>Выезд в 7</details>", "Маршрут", true],
    ["Мои́ кофейни", "мои кофейни", true],
    ["Мой кофе", "Мой кофе".normalize("NFD"), true],
    ["<3 люблю вас", "<3 люблю", true],
    ["👍", "👍", true],
    ["👍", "🔥", false],
    ["👍 Берём", "👍", false],
    ["Берём", "…", false],
  ])("tells whether «%s» begins with «%s»: %s", (text, beginning, expected) => {
    expect(beginsWith(text, beginning)).toBe(expected);
  });

  it("knows the beginning of a message however either of them is dressed, and wherever the quotation stops", () => {
    fc.assert(fc.property(dressed, fc.nat(), ([first, ...rest], cut) => {
      const text = [first!, ...rest].map(([part, dress]) => dress(part)).join(" ");
      const [firstWord, , quoteFirst] = first!;
      const tail = Array.from(rest.map(([part, , dress]) => ` ${dress(part)}`).join(""));
      expect(beginsWith(text, quoteFirst(firstWord) + tail.slice(0, cut % (tail.length + 1)).join(""))).toBe(true);
    }));
  });

  it("never takes a message for the named one when their words part before the quotation ends", () => {
    fc.assert(fc.property(dressed, fc.nat(), dressed, (parts, at, rest) => {
      const text = parts.map(([part, dress]) => dress(part)).join(" ");
      // «щ» is outside the generated letters, so the quotation differs from the message at this very place.
      const quoted = [...parts.slice(0, at % parts.length), ...rest].map(([part, , dress], index) => dress(index === at % parts.length ? `щ${part}` : part)).join(" ");
      expect(beginsWith(text, quoted)).toBe(false);
    }));
  });
});
