/**
 * Links to messages of the current chat, written by the model as `[words](#4415)`.
 *
 * Constructs covered:
 * - Only links outside code count; an image mark, a word anchor and a bare number are left alone.
 * - A known number becomes the message's address, an unknown one leaves its words.
 * - An address exists only for a supergroup and opens only for its members.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  isTelegramMessageAddress,
  messageReferenceNumbers,
  telegramMessageAddress,
  withMessageAddresses,
  withoutMessageAddresses,
} from "./message-reference.js";

const ADDRESS = "https://t.me/c/3141219398/7877";

describe("messageReferenceNumbers", () => {
  it("collects each referenced number once, in order", () => {
    expect(messageReferenceNumbers("[ролик](#4415) и [спор](#4320), снова [он же](#4415)")).toEqual(["4415", "4320"]);
  });

  it("finds a reference inside a collapsible block and beside brackets in its words", () => {
    expect(messageReferenceNumbers("<details><summary>Темы</summary>\n\n- [порт [GTA] на маке](#4394)\n\n</details>")).toEqual(["4394"]);
  });

  it.each([
    ["inline code", "`[ролик](#4415)`"],
    ["a code block", "```\n[ролик](#4415)\n```"],
    ["an image mark", "![ролик](#4415)"],
    ["a word anchor", "[раздел](#itog)"],
    ["a bare number", "запись #4415"],
    ["a web link with a fragment", "[дока](https://example.com/#4415)"],
    ["zero", "[ничто](#0)"],
  ])("ignores %s", (_name, markdown) => {
    expect(messageReferenceNumbers(markdown)).toEqual([]);
  });
});

describe("withMessageAddresses", () => {
  it("puts the address of a known message behind the words", () => {
    expect(withMessageAddresses("вот [тот ролик](#4415), 0:39", new Map([["4415", ADDRESS]])))
      .toBe(`вот [тот ролик](${ADDRESS}), 0:39`);
  });

  it("leaves only the words of a reference without an address", () => {
    expect(withMessageAddresses("вот [тот ролик](#9999), 0:39", new Map())).toBe("вот тот ролик, 0:39");
  });

  it("keeps code and every other link as written", () => {
    const markdown = "`[a](#1)` [b](https://example.com) ![c](/workspace/group/a.png) [d](#itog)";
    expect(withMessageAddresses(markdown, new Map([["1", ADDRESS]]))).toBe(markdown);
  });

  it("leaves no reference behind and never touches text without one", () => {
    fc.assert(fc.property(
      fc.array(fc.oneof(
        fc.constantFrom("текст ", "**жирно** ", "[раздел](#itog) ", "[сайт](https://example.com) ", "\n\n"),
        fc.integer({ max: 99_999, min: 1 }).map((number) => `[слова](#${number}) `),
      ), { maxLength: 12 }),
      fc.uniqueArray(fc.integer({ max: 99_999, min: 1 }).map(String), { maxLength: 6 }),
      (parts, known) => {
        const markdown = parts.join("");
        const result = withMessageAddresses(markdown, new Map(known.map((number) => [number, ADDRESS])));
        expect(messageReferenceNumbers(result)).toEqual([]);
        if (messageReferenceNumbers(markdown).length === 0) expect(result).toBe(markdown);
      },
    ));
  });
});

describe("withoutMessageAddresses", () => {
  it("leaves the words of a sent link to a message and every other link", () => {
    expect(withoutMessageAddresses(`[тот ролик](${ADDRESS}) и [сайт](https://example.com/c/1/2)`))
      .toBe("тот ролик и [сайт](https://example.com/c/1/2)");
  });
});

describe("telegramMessageAddress", () => {
  it("builds the members-only address of a supergroup message", () => {
    expect(telegramMessageAddress("-1003141219398", "7877")).toBe(ADDRESS);
  });

  it.each([
    ["a private chat", "369035217"],
    ["an ordinary group", "-5306107028"],
    ["something that is not a chat id", "AiHubFeedChat"],
  ])("has no address in %s", (_name, chatId) => {
    expect(telegramMessageAddress(chatId, "7877")).toBeNull();
  });
});

describe("isTelegramMessageAddress", () => {
  it("accepts exactly the address the server builds", () => {
    expect(isTelegramMessageAddress(ADDRESS)).toBe(true);
  });

  it.each([
    "https://t.me/AiHubFeedChat/7877",
    "https://t.me/c/3141219398/7877?comment=1",
    "https://t.me/c/3141219398/7877/../../../bot?start=x",
    "https://t.me/c/3141219398",
    "https://t.me.evil.com/c/1/2",
    "https://t.me@evil.com/c/1/2",
    "https://t.me\\@evil.com/c/1/2",
    "http://t.me/c/1/2",
    "tg://privatepost?channel=1&post=2",
  ])("refuses %s", (url) => {
    expect(isTelegramMessageAddress(url)).toBe(false);
  });
});
