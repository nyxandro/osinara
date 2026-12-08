/**
 * The confirmation cards of `manage_bitrix24`.
 *
 * Constructs covered:
 * - A link's card names the group, the chat and both rights, and closes with the sentences of exactly those rights.
 * - Every closing sentence is one the declaration lists, so the core accepts the card.
 * - A call that waits for no button, or is not valid, has no card.
 */
import { describe, expect, it } from "vitest";

import { manageBitrix24Card } from "./bitrix24-approval-cards.js";
import { BITRIX24_DECLARATION } from "./connector.js";

const LINK = {
  action: "link", canRead: false, canWrite: true, chat: "chat5", chatTitle: "Проект\nАльфа", groupTitle: "Клиент Альфа", telegramChatId: "-100111",
};

describe("manage_bitrix24 cards", () => {
  it("names the group, the chat and the rights of a link", () => {
    const card = manageBitrix24Card(LINK);

    expect(card.facts).toEqual([
      "Telegram-группа: «Клиент Альфа»",
      "Чат Битрикс24: «Проект Альфа» (chat5)",
      "Писать: да",
      "Читать: нет",
    ]);
  });

  it("closes each card with a sentence the declaration lists, different for each set of rights", () => {
    const consequences = [
      manageBitrix24Card({ action: "disconnect" }).consequence,
      ...[[true, false], [false, true], [true, true]].map(([canRead, canWrite]) => manageBitrix24Card({ ...LINK, canRead, canWrite }).consequence),
    ];

    expect(new Set(consequences).size).toBe(consequences.length);
    for (const consequence of consequences) expect(BITRIX24_DECLARATION.approvalConsequences).toContain(consequence);
  });

  it("has no card for a call without a button or with invalid input", () => {
    for (const input of [
      { ...LINK, canWrite: false },
      { ...LINK, chat: "5" },
      { action: "unlink", telegramChatId: "-100111" },
      { action: "status" },
    ]) {
      expect(() => manageBitrix24Card(input)).toThrow("AGENT_APPROVAL_INPUT_INVALID");
    }
  });
});
