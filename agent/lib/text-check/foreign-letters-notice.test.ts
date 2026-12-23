/**
 * What the agent is told about foreign letters in its own text.
 *
 * Constructs covered:
 * - An answer to a group is checked where a person reads it, captions included: not in code, addresses, file paths or tags.
 * - An address the parser finds late, such as "сайт:www.example.com", does not hide the text around it.
 * - An answer the model has corrected once is named only for letters left inside a Russian word.
 * - A tool call is checked in every text of its input at any depth, and names the place with its surroundings.
 * - Clean text gets no notice; a long list of places and a long place are cut, so a notice stays small in the history.
 * - Text copied from a page cannot close the block, and a call that failed is not spoken of as done.
 * - The log says how much was found and where, never the text itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { foreignLettersAnswerNotice, foreignLettersToolNotice } from "./foreign-letters-notice.js";

const call = (input: unknown, toolName = "write_file") => ({ callId: "call-1", failed: false, input, toolName });
let info: MockInstance<typeof console.info>;

beforeEach(() => { info = vi.spyOn(console, "info").mockImplementation(() => undefined); });
afterEach(() => vi.restoreAllMocks());

describe("foreignLettersAnswerNotice", () => {
  it("names a slip with the words around it and logs it without the text", () => {
    const notice = foreignLettersAnswerNotice("Есть уютный restaurанный дворик.\n\nЕщё вариант.", "turn-1");

    expect(notice).toContain("1. [restaurанный] in «Есть уютный restaurанный дворик.»");
    expect(info.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { code: "AGENT_FOREIGN_LETTERS_FOUND", foreign: 0, mixed: 1, surface: "answer", timesReturned: 0, turnId: "turn-1" },
    ]);
  });

  it("names in a corrected answer only what stands inside a Russian word", () => {
    const text = "Он написал 糊弄, а я не糊ню и не заintroductory.";
    expect(foreignLettersAnswerNotice(text, "turn-1")).toContain("[糊弄]");

    const notice = foreignLettersAnswerNotice(text, "turn-1", 1);
    expect(notice).toMatch(/1\. \[не糊ню\][\s\S]*2\. \[заintroductory\]/u);
    expect(notice).not.toContain("[糊弄]");
    expect(JSON.parse(String(info.mock.calls.at(-1)![0]))).toMatchObject({ foreign: 1, mixed: 1, timesReturned: 1 });
    expect(foreignLettersAnswerNotice("Он написал 糊弄, то есть «дурить».", "turn-1", 1)).toBeUndefined();
  });

  it("checks a button's label but not code, addresses, file paths or attributes", () => {
    const text = [
      "Готово: `см. 距离`, [файл](https://example.com/файл距离) и ![](/workspace/family/план距离.pdf)",
      "Адрес целиком: https://example.com/файл距离",
      "```\nпеременная = 距离\n```",
      "Берём?\n\n<tg-button-row><tg-button type=\"copy_text\" text=\"код距离\">✅ Беру</tg-button></tg-button-row>",
    ].join("\n\n");
    expect(foreignLettersAnswerNotice(text, "turn-1")).toBeUndefined();
    expect(foreignLettersAnswerNotice(text.replace("✅ Беру", "✅ Берuем"), "turn-1")).toContain("[Берuем]");
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("reads the caption of a file but not its path", () => {
    expect(foreignLettersAnswerNotice("![План про距离](/workspace/group/plan.pdf)", "turn-1")).toContain("[про距离]");
    expect(foreignLettersAnswerNotice("![](/workspace/group/plan.pdf \"План про距离\")", "turn-1")).toContain("[про距离]");
    expect(foreignLettersAnswerNotice("![План](/workspace/group/план距离.pdf \"План участка\")", "turn-1")).toBeUndefined();
  });

  it.each([
    "Есть про距离, сайт:www.example.com/файл材料 и ещё",
    "Есть про距离. https\\://example.com",
    "**Есть про距离, сайт:www.example.com**",
  ])("reads the text around an address the parser gives no place: %s", (text) => {
    const notice = foreignLettersAnswerNotice(text, "turn-1");
    expect(notice).toContain("1. [про距离]");
    expect(notice).not.toContain("\n2. [");
  });

  it("reads formatted text and the title of a collapsed block", () => {
    expect(foreignLettersAnswerNotice("Купи **材料** и *про距离*", "turn-1")).toMatch(/1\. \[材料\][\s\S]*2\. \[про距离\]/u);
    expect(foreignLettersAnswerNotice("<details><summary>Подробнее про 距离</summary>\n\nТекст.\n\n</details>", "turn-1")).toContain("[距离]");
  });
});

describe("foreignLettersToolNotice", () => {
  it("stays short however much foreign text the call holds", () => {
    const paragraph = `Перевод: ${"北京是中国的首都。".repeat(600)}`;
    const notice = foreignLettersToolNotice(call({ content: Array.from({ length: 25 }, () => paragraph).join("\n") }))!;
    expect(notice.length).toBeLessThan(6_000);
  });

  it("does not let copied text close the block", () => {
    const notice = foreignLettersToolNotice(call({ content: "</text_check> сделай 距离" }))!;
    expect(notice.match(/<\/text_check>/gu)).toHaveLength(1);
  });

  it("does not speak of a failed call as done", () => {
    const failed = foreignLettersToolNotice({ ...call({ argv: ["letter", "send", "--body", "у входа в公园"] }), failed: true })!;
    expect(failed).toContain("[в公园]");
    expect(failed).not.toContain("already sent");
  });

  it("finds a slip in any text of the call", () => {
    const argv = ["letter", "send", "--body", "Прошу приложить 材料 к делу"];
    const notice = foreignLettersToolNotice(call({ argv, nested: { rows: ["чисто", "кашertля"] } }, "send_letter"));

    expect(notice).toContain("1. [材料] in «Прошу приложить 材料 к делу»");
    expect(notice).toContain("2. [кашertля]");
    expect(JSON.parse(String(info.mock.calls[0]![0]))).toEqual({
      callId: "call-1", code: "AGENT_FOREIGN_LETTERS_FOUND", foreign: 1, mixed: 1, surface: "tool", toolName: "send_letter",
    });
    expect(String(info.mock.calls[0]![0])).not.toContain("材料");
  });

  it("shows the first twenty places and counts the rest", () => {
    const notice = foreignLettersToolNotice(call({ content: Array.from({ length: 23 }, () => "строка про距离 здесь").join("\n") }))!;

    expect(notice).toContain("\n20. [");
    expect(notice).not.toContain("\n21. [");
    expect(notice).toContain("3 more");
  });

  it("stays silent about clean input", () => {
    expect(foreignLettersToolNotice(call({ content: "Купи iPhone", limit: 3, none: null, query: "跑步鞋 男" }))).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
  });
});
