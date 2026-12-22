/**
 * Foreign letters inside Russian text.
 *
 * Constructs covered:
 * - A slip is found with the exact word to replace: letters of another writing system, glued to Russian or apart, and
 *   Latin letters inside a Russian word.
 * - Ordinary text stays clean: foreign words of their own, units, look-alike letters, accents, commands and their
 *   patterns, and a line written wholly in another language.
 * - For any text the places come in order, never overlap and cut the source exactly; a foreign letter put into Russian
 *   text is always found, and Russian with separate Latin words never is.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { hasUnpairedSurrogate } from "../unicode-text.js";
import { findForeignLetters } from "./foreign-letters.js";

const fragments = (text: string) => findForeignLetters(text).map((place) => `${place.kind}:${place.fragment}`);

describe("findForeignLetters", () => {
  it.each([
    ["уютный restaurанный дворик", ["mixed:restaurанный"]],
    ["кашertля и температура", ["mixed:кашertля"]],
    ["см. ниже про距离. Дальше", ["foreign:про距离"]],
    ["приложите 材料 к делу", ["foreign:材料"]],
    ["юрлица签约ают договор", ["foreign:юрлица签约ают"]],
    ["ответят 所以 ждём, и替补 зеленью", ["foreign:所以", "foreign:и替补"]],
    ["блюда 餐厅, 料理 и суп", ["foreign:餐厅, 料理"]],
    ["он сказал שלום всем", ["foreign:שלום"]],
    // Formatting between two places keeps them apart: each has its own text to change.
    ["Купи **材料**, **距离** домой", ["foreign:材料", "foreign:距离"]],
    ["| Слово | 材料 | 距离 |", ["foreign:材料", "foreign:距离"]],
    ["первая строка\nвторая держуmatter строка", ["mixed:держуmatter"]],
  ])("finds the slip in %j", (text, expected) => {
    expect(fragments(text)).toEqual(expected);
  });

  it.each([
    "Купи iPhone и проверь Wi-Fi на web-сервере",
    "толщина 5 μм, угол π/2, 10 кВт",
    // Look-alikes read as the right word: «запахa» ends with a Latin «a», «дейcтвуют» holds a Latin «c».
    "от запахa и дейcтвуют",
    "Карéн и ёлка, йод",
    "printf '\\nФлаги:\\tЗначение'",
    "grep -E '[a-zа-я]+' файл.txt",
    "sed -E 's/[a-zёа-я]+/слово/'",
    "echo -e '\\033[31mОшибка\\033[0m и \\x1b[1;32mГотово'",
    "printf '%dмин %02dсек' && date +%Yгод",
    '{"text":"\\u00abТекст\\u00bb"}',
    // A foreign abbreviation with a Russian ending is written so on purpose.
    "PDFка и SMSками, IDшник, APIшка",
    "餐厅在哪里？\nThis line is English",
  ])("leaves %j alone", (text) => {
    expect(fragments(text)).toEqual([]);
  });

  const russian = fc.stringMatching(/^[а-яё]{1,12}$/u);
  const latin = fc.stringMatching(/^[a-z]{1,10}$/u);
  const gap = fc.constantFrom(" ", ", ", ". ", "\n", " — ", "-");

  it("finds nothing in Russian with separate Latin words", () => {
    fc.assert(fc.property(fc.array(fc.tuple(fc.oneof(russian, latin), gap)), (parts) => {
      expect(findForeignLetters(parts.flat().join(""))).toEqual([]);
    }));
  });

  it("always finds a foreign letter put into a Russian word", () => {
    fc.assert(fc.property(russian, fc.constantFrom("字", "ก", "ש", "한", "あ", "q", "r"), russian, (before, letter, after) => {
      const word = `${before}${letter}${after}`;
      expect(findForeignLetters(`слово ${word} здесь`).map((place) => place.fragment)).toEqual(word.length < 3 ? [] : [word]);
    }));
  });

  it("returns ordered places that cut the source exactly", () => {
    const piece = fc.oneof(russian, latin, gap, fc.constantFrom("距离", "restaurанный", "🙂", "\\n", "é", "𠮷", "1"), fc.string({ unit: "grapheme" }));
    fc.assert(fc.property(fc.array(piece), (pieces) => {
      const text = pieces.join("");
      let end = 0;
      for (const place of findForeignLetters(text)) {
        expect(place.start).toBeGreaterThanOrEqual(end);
        expect(text.slice(place.start, place.end)).toBe(place.fragment);
        expect(hasUnpairedSurrogate(place.fragment)).toBe(false);
        expect(place.end).toBeGreaterThan(place.start);
        end = place.end;
      }
    }));
  });
});
