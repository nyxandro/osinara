/**
 * The webhook address in the owner's message.
 *
 * Constructs covered:
 * - The address is found anywhere in any text, whole: portal, user and token; the message is "alone" only when
 *   nothing but the address was sent.
 * - Ordinary links to the portal (a task, a chat, a file, a REST method's page) are not taken for a webhook.
 * - The declaration's pattern, which the core uses before the queue, agrees with the parser.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { BITRIX24_WEBHOOK_PATTERN } from "./connector.js";
import { parseWebhook } from "./bitrix24-webhook.js";

const label = fc.stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,10}[a-z0-9])?$/u);
const host = fc.tuple(label, fc.constantFrom("bitrix24.ru", "bitrix24.com", "corp.example.org")).map(([name, zone]) => `${name}.${zone}`);
const token = fc.stringMatching(/^[a-z0-9]{8,64}$/u);
const userId = fc.integer({ max: 999_999_999, min: 1 });
// Any text a person may put around the address.
const surrounding = fc.string({ maxLength: 40, unit: "grapheme" }).filter((text) => !BITRIX24_WEBHOOK_PATTERN.test(text));

describe("bitrix24 webhook address", () => {
  it("finds the whole address in any message, and only an address alone counts as alone", () => {
    // What may follow the address directly: a space, a line break, punctuation; a letter would lengthen the token.
    const glue = fc.constantFrom(" ", "\n", ".", ",", ")", "");
    fc.assert(fc.property(host, userId, token, surrounding, glue, surrounding, fc.boolean(), (portal, user, secret, before, join, after, slash) => {
      fc.pre(join !== "" || after === "");
      const address = `https://${portal.toUpperCase()}/rest/${user}/${secret}${slash ? "/" : ""}`;
      const text = `${before} ${address}${join}${after}`;

      expect(BITRIX24_WEBHOOK_PATTERN.test(text)).toBe(true);
      expect(parseWebhook(text)).toEqual({
        aloneInMessage: before.trim() === "" && `${join}${after}`.trim() === "",
        host: portal,
        token: secret,
        userId: user,
      });
    }), {
      examples: [
        ["b24-a1b2c3.bitrix24.ru", 1, "abcdef0123456789", "", "", "", true],
        ["portal.bitrix24.ru", 12, "k3y4value5x6y7z8", "Вот вебхук:", " ", "спасибо", false],
        ["portal.bitrix24.ru", 3, "k3y4value5x6y7z8", "", ".", "", false],
      ],
    });
  });

  it("does not take an ordinary link to the portal for a webhook", () => {
    fc.assert(fc.property(host, fc.integer({ max: 99_999, min: 1 }), (portal, id) => {
      for (const link of [
        `https://${portal}/company/personal/user/${id}/tasks/task/view/${id}/`,
        `https://${portal}/online/?IM_DIALOG=chat${id}`,
        `https://${portal}/disk/downloadFile/${id}/?&ncc=1&filename=report.pdf`,
        `https://${portal}/workgroups/group/${id}/`,
        `https://${portal}/rest/download.json?token=imbot%7C${id}`,
        `https://apidocs.bitrix24.ru/api-reference/chat-bots/chat-bots-v2/imbot.v2/${id}.html`,
      ]) {
        expect(BITRIX24_WEBHOOK_PATTERN.test(`смотри ${link}`)).toBe(false);
        expect(parseWebhook(link)).toBeNull();
      }
    }));
  });

  it("treats a method name after the address as other text", () => {
    expect(parseWebhook("https://portal.bitrix24.ru/rest/1/abcdef0123456789/profile.json")).toMatchObject({
      aloneInMessage: false,
      token: "abcdef0123456789",
    });
  });
});
