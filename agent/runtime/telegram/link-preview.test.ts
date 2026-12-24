/**
 * The card Telegram shows under a plain message with a link (#635).
 *
 * Constructs covered:
 * - One link may keep its card; with two and more there is none, bare site names included, since Telegram links them itself, Cyrillic ones too.
 * - The same address twice is one link; an e-mail, a number and an abbreviation are none.
 */
import { describe, expect, it } from "vitest";

import { linkPreviewOptions } from "./link-preview.js";

const OFF = { link_preview_options: { is_disabled: true } };

describe("linkPreviewOptions", () => {
  it.each([
    ["Тариф: https://metro.example/tarify", {}],
    ["Без ссылок, т.е. просто текст, v0.89.3, 24.12.2026 и anna@example.com", {}],
    ["https://metro.example/tarify, и ещё раз: https://metro.example/tarify.", {}],
    ["Смотри github.com/openai/codex (https://github.com/openai/codex)", {}],
    ["Тариф: https://metro.example/tarify\nНовость: https://news.example/metro", OFF],
    ["Есть docs.example.com/guide и www.shop.example", OFF],
    ["(https://a.example/x), «https://b.example/y»", OFF],
    ["(см. https://a.example/x), то же: https://a.example/x", {}],
    ["Живёт на ул.Ленина, т.е. рядом с пл.Мира", {}],
    ["Подать можно на госуслуги.рф", {}],
    ["Подать можно на госуслуги.рф и гибдд.рф", OFF],
    ["https://ru.wikipedia.org/wiki/Меркурий_(планета) и https://ru.wikipedia.org/wiki/Меркурий_(мифология)", OFF],
    ["https://a.example,https://b.example", OFF],
  ])("%s", (text, options) => {
    expect(linkPreviewOptions(text)).toEqual(options);
  });
});
