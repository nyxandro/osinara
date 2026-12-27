/**
 * Standalone Telegram message directive tests.
 *
 * Constructs covered:
 * - `readTelegramStandaloneDirective`: the model's request to send a group answer without a reply.
 * - The directive never reaches a person, on its own line or inside text.
 * - Directives inside fenced or indented code stay literal content of the answer.
 * - Other transport directives are left for their own readers.
 * - `[[reply:#N]]` names the message of the chat the answer goes under (#652) by the same rules.
 */
import { describe, expect, it } from "vitest";

import {
  readTelegramStandaloneDirective,
  TELEGRAM_STANDALONE_DIRECTIVE,
} from "./telegram-standalone-directive.js";

const directive = TELEGRAM_STANDALONE_DIRECTIVE;

describe("readTelegramStandaloneDirective", () => {
  it("keeps an ordinary answer as a reply to the triggering message", () => {
    expect(readTelegramStandaloneDirective("Код домофона 4271.")).toEqual({
      markdown: "Код домофона 4271.",
      standalone: false,
    });
  });

  it("marks an answer opened by the directive line as a standalone message", () => {
    const markdown = `${directive}\nСоседи, у нас на 4 этаже опять затопило с потолка.`;

    expect(readTelegramStandaloneDirective(markdown)).toEqual({
      markdown: "Соседи, у нас на 4 этаже опять затопило с потолка.",
      standalone: true,
    });
  });

  it("accepts the directive line anywhere outside code, with trailing whitespace or CRLF", () => {
    expect(readTelegramStandaloneDirective(`Объявление\r\n${directive}  \r\nвторая строка`))
      .toEqual({ markdown: "Объявление\r\nвторая строка", standalone: true });
  });

  it("does not widen the gap between paragraphs where the directive line stood", () => {
    expect(readTelegramStandaloneDirective(`Первый абзац\n\n${directive}\n\nВторой абзац`))
      .toEqual({ markdown: "Первый абзац\n\nВторой абзац", standalone: true });
  });

  it("removes a directive written inside text instead of showing it to a person", () => {
    expect(readTelegramStandaloneDirective(`Готово ${directive} текст для соседей`)).toEqual({
      markdown: "Готово текст для соседей",
      standalone: true,
    });
  });

  it("leaves the aside directive for the presentation layer", () => {
    expect(readTelegramStandaloneDirective(`${directive}\nОбъявление\n[[split]]\nкстати`))
      .toEqual({ markdown: "Объявление\n[[split]]\nкстати", standalone: true });
  });

  it("keeps a directive inside a fenced code block literal", () => {
    const markdown = `Пример:\n\`\`\`\n${directive}\n\`\`\``;

    expect(readTelegramStandaloneDirective(markdown)).toEqual({ markdown, standalone: false });
  });

  it("keeps blank lines inside a code block of a standalone answer", () => {
    const code = "```\nа\n\n\n\nб\n```";

    expect(readTelegramStandaloneDirective(`${directive}\n${code}`))
      .toEqual({ markdown: code, standalone: true });
  });

  it("keeps a directive on an indented code line literal", () => {
    const markdown = `Пример:\n\n    ${directive}`;

    expect(readTelegramStandaloneDirective(markdown)).toEqual({ markdown, standalone: false });
  });

  it("reduces an answer made of the directive alone to empty text", () => {
    expect(readTelegramStandaloneDirective(`  ${directive}  `)).toEqual({
      markdown: "",
      standalone: true,
    });
  });

  it.each([
    ["its documented form", "[[reply:#4415]]"],
    ["a number without the mark", "[[reply:4415]]"],
    ["spaces around the number", "[[reply: #4415 ]]"],
  ])("reads the message to answer from %s", (_name, line) => {
    expect(readTelegramStandaloneDirective(`${line}\nДа, он на месте.`)).toEqual({
      markdown: "Да, он на месте.",
      replyTo: "4415",
      standalone: false,
    });
  });

  it("follows the first named message and lets it win over a standalone line", () => {
    expect(readTelegramStandaloneDirective(`${directive}\n[[reply:#12]]\n[[reply:#13]]\nтекст`))
      .toEqual({ markdown: "текст", replyTo: "12", standalone: false });
  });

  it("removes a reply line without a usable number and keeps the ordinary place", () => {
    expect(readTelegramStandaloneDirective("[[reply:#0]]\nтекст")).toEqual({ markdown: "текст", standalone: false });
    expect(readTelegramStandaloneDirective("[[reply:@nyx]]\nтекст")).toEqual({ markdown: "текст", standalone: false });
  });

  it("keeps a reply line inside code literal", () => {
    const markdown = "Пример:\n```\n[[reply:#4415]]\n```";

    expect(readTelegramStandaloneDirective(markdown)).toEqual({ markdown, standalone: false });
  });
});
