/**
 * Repair of the tags a model left broken (#649).
 *
 * Constructs covered:
 * - Only the wrong tag becomes text: a block without a heading, a stray closing tag, a tag named in
 *   prose, an inline tag nobody closed. Everything written right around it stays live.
 * - A collapsible block that is only not closed is left for the sanitizer, which closes it.
 * - Code keeps its own characters, and text without mistakes is returned as it was.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { formatTelegramFinalPresentation } from "./telegram-final-presentation.js";
import { repairTelegramMarkup } from "./telegram-markup-repair.js";

const block = (title: string, body: string) => `<details><summary>${title}</summary>\n\n${body}\n\n</details>`;
const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length;
const shown = (markdown: string) => formatTelegramFinalPresentation(markdown).map((chunk) => chunk.text).join("\n");

describe("repairTelegramMarkup", () => {
  it.each([
    ["one block", `итог\n\n${block("Подробнее", "текст")}`],
    ["blocks in a row and nested ones", `итог\n\n${block("A", "раз")}\n\n${block("B", block("C", "два"))}`],
    ["an open block", "итог\n\n<details open><summary>A</summary>\n\nраз\n\n</details>"],
    ["inline tags", "H<sub>2</sub>O и <u>важно <sup>1</sup></u>"],
    ["tags inside code", "`<details>` и\n```html\n<summary>\n```"],
    ["no tags", "2 < 3 и 5 > 4"],
  ])("leaves %s as written", (_name, markdown) => {
    expect(repairTelegramMarkup(markdown)).toEqual({ markdown, repaired: false });
  });

  it("turns only the pair named in prose into text and keeps the block around it", () => {
    const { markdown, repaired } = repairTelegramMarkup(block("Промпт", "дозакрывать теги, сначала <details>...</details>: сейчас"));

    expect(repaired).toBe(true);
    expect(markdown).toBe(block("Промпт", "дозакрывать теги, сначала &lt;details&gt;...&lt;/details&gt;: сейчас"));
  });

  it("does not let an opening tag named in prose take the closing tag of the real block", () => {
    expect(repairTelegramMarkup(block("A", "тег <details> открывает блок")).markdown)
      .toBe(block("A", "тег &lt;details&gt; открывает блок"));
  });

  it.each([
    ["a stray closing tag", "текст\n\n</details>", "текст\n\n&lt;/details&gt;"],
    ["a block without a heading", "<details>\nтекст\n</details>", "&lt;details&gt;\nтекст\n&lt;/details&gt;"],
    ["a heading outside a block", "<summary>A</summary> текст", "&lt;summary&gt;A&lt;/summary&gt; текст"],
    ["an inline tag nobody closed", "вот <u>важное", "вот &lt;u&gt;важное"],
    ["a tag broken across lines and its pair", "<details\nopen><summary>A</summary> б</details>", "<details\nopen>&lt;summary&gt;A&lt;/summary&gt; б&lt;/details&gt;"],
    ["a moment without its zone", "встреча <tg-time at=\"2026-11-07\" format=\"D\">7 ноября</tg-time>", "встреча &lt;tg-time at=\"2026-11-07\" format=\"D\"&gt;7 ноября&lt;/tg-time&gt;"],
    ["crossed inline tags", "<u>a <sub>b</u> c</sub>", "<u>a &lt;sub&gt;b</u> c&lt;/sub&gt;"],
  ])("shows %s as text", (_name, markdown, expected) => {
    expect(repairTelegramMarkup(markdown)).toEqual({ markdown: expected, repaired: true });
  });

  it("keeps a block whose heading names a tag", () => {
    expect(repairTelegramMarkup("<details><summary>Тег <details> в ответе</summary>\n\nтекст\n\n</details>").markdown)
      .toBe("<details><summary>Тег &lt;details&gt; в ответе</summary>\n\nтекст\n\n</details>");
  });

  it("sees code that starts right after the heading", () => {
    const { markdown, repaired } = repairTelegramMarkup("<details><summary>Код</summary>\n```html\n<details>\n```\n\n</details>");
    expect(repaired).toBe(false);
    expect(markdown).toBe("<details><summary>Код</summary>\n\n```html\n<details>\n```\n\n</details>");
  });

  it("changes nothing on a second pass", () => {
    const piece = fc.constantFrom("<tg-collage>", "</tg-collage>", "<tg-time at=\"2026-11-07\">", "</tg-time>", "<details>", "<details open>", "</details>", "<summary>", "</summary>", "<u>", "</u>", "<sub>", "</sub>", "`<u>`", "слово ", "\n\n", "\n");
    fc.assert(fc.property(fc.array(piece, { maxLength: 24 }), (pieces) => {
      const once = repairTelegramMarkup(pieces.join("")).markdown;
      expect(repairTelegramMarkup(once)).toEqual({ markdown: once, repaired: false });
    }));
  });
});

describe("an answer with broken markup", () => {
  it("closes the last block and keeps every other one collapsed", () => {
    const answer = shown(`итог\n\n${block("A", "раз")}\n\n${block("B", "два")}\n\n<details><summary>C</summary>\n\nтри`);

    expect(count(answer, /<details>/gu)).toBe(3);
    expect(count(answer, /<\/details>/gu)).toBe(3);
    expect(answer).not.toContain("&lt;");
  });

  it("keeps its blocks when an inline tag in one of them is broken", () => {
    const answer = shown(`итог\n\n${block("A", "вот <u>важное")}`);

    expect(answer).toContain("<details><summary>A</summary>");
    expect(answer).toContain("&lt;u&gt;важное");
  });

  it.each([
    ["a price in a heading", `итог\n\n${block("Дешевле, если цена < 5000 ₽", "раз")}\n\n${block("B", "два")}`, 2],
    ["a comparison before an inline tag", `если x < 5, то <u>важно</u>\n\n${block("A", "раз")}`, 1],
    ["a wrong moment beside a block", `<tg-time at="2026-11-07" format="D">7 ноября</tg-time>\n\n${block("A", "раз")}`, 1],
    ["a gallery nobody closed", `итог\n\n<tg-collage>\n\n${block("A", "раз")}`, 1],
  ])("keeps the blocks collapsed beside %s", (_name, markdown, blocks) => {
    const answer = shown(markdown);
    expect(count(answer, /<details>/gu)).toBe(blocks);
    expect(answer).not.toMatch(/&lt;\/?(?:details|summary|u)\b/u);
  });

  it("never sends an unbalanced tag, whatever the model wrote", () => {
    const piece = fc.constantFrom("5 < 6 ", "<tg-collage>", "</tg-collage>", "<details>", "</details>", "<summary>", "</summary>", "<details><summary>T</summary>\n\n", "<u>", "</u>", "слово ", "\n\n", "\n[[split]]\n");
    fc.assert(fc.property(fc.array(piece, { maxLength: 20 }), (pieces) => {
      for (const chunk of formatTelegramFinalPresentation(pieces.join(""))) {
        if (chunk.format !== "rich") continue;
        for (const tag of ["details", "summary", "u"]) {
          expect(count(chunk.text, new RegExp(`<${tag}(?: open)?>`, "gu")), tag).toBe(count(chunk.text, new RegExp(`</${tag}>`, "gu")));
        }
      }
    }));
  });
});
